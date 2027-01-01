import { runCommitHook } from "../git/commit-hook"
import { GitMemoryRepo, type GitCommitAuthor, type GitPathState } from "../git"
import { advanceHead, commitTree } from "../git/private-tree"
import { provenanceStrippedTrailers, restampContent, strippedLegacyUserHeader } from "../tools/claim-frontmatter"
import { decodeLedgerBytes, encodeLedgerBytes } from "./bytes"
import { existsSync } from "../fs/resilient"
import {
  clearMarker,
  listBase,
  markerPath,
  pendingSave,
  saveMarker,
  unownedStaging,
  type AfterWrite,
} from "./publication-marker"
import { parseLog } from "./ops"
import { ledgerInput, renderChange, withMissingReceipts, union, type Images, type RequiredImages } from "./images"
import { AGREEMENTS_LOG_PATH, AGREEMENTS_PATH, ledgerPaths } from "./types"

export async function readImage(repo: GitMemoryRepo, oid?: string) {
  return oid ? decodeLedgerBytes(await repo.pathState.readBlobBytes(oid)) : undefined
}

async function snapshot(repo: GitMemoryRepo, parent: string, previous?: GitPathState) {
  const tree = (await repo.git.run(["ls-tree", "-z", parent, "--", ...ledgerPaths])).stdout.split("\0")
  const committed = (path: string) => tree.find((entry) => entry.endsWith("\t" + path))
  const states = await repo.pathState.captureAll(ledgerPaths)
  const cache = new Map<string, string | undefined>()
  async function read(oid?: string) {
    if (oid && !cache.has(oid)) cache.set(oid, await readImage(repo, oid))
    return oid ? cache.get(oid) : undefined
  }
  async function images(oid: (path: string) => string | undefined) {
    return { log: await read(oid(AGREEMENTS_LOG_PATH)), picture: await read(oid(AGREEMENTS_PATH)) }
  }
  const headOid = (path: string) => committed(path)?.split(/[ \t]/)[2]
  const head = await images(headOid)
  const index = await images((path) => states.get(path)?.index?.oid)
  const work = await images((path) => {
    const file = states.get(path)?.worktree
    return file?.kind === "file" ? file.oid : undefined
  })
  const verify = async () => {
    const now = await repo.pathState.captureAll(ledgerPaths)
    return ledgerPaths.every((path) => JSON.stringify(now.get(path)) === JSON.stringify(states.get(path)))
  }
  const staged = ledgerPaths.filter((path) => {
    const entry = states.get(path)?.index
    return committed(path) !== (entry ? entry.mode + " blob " + entry.oid + "\t" + path : undefined)
  })
  const prior = previous?.worktree
  const old =
    prior?.kind === "file" && work.picture && work.picture !== head.picture ? await read(prior.oid) : undefined
  const base = listBase(work.picture, head.picture, old)
  return { head, index, work, states, verify, staged, base, headOid }
}

async function target(repo: GitMemoryRepo, path: string, pre: GitPathState | undefined, text: string) {
  if (!pre) throw new Error("Missing ledger input")
  const oid = await repo.pathState.hashWorktreeBlob(encodeLedgerBytes(text), true)
  const mode = process.platform === "win32" ? 0o644 : pre.worktree.kind === "file" ? pre.worktree.mode & 0o700 : 0o600
  const index = { mode: pre.index?.mode ?? "100644", oid }
  const worktree = { kind: "file" as const, mode, oid }
  return { path, pre, post: { index, worktree } }
}

async function checkout(repo: GitMemoryRepo, paths: Awaited<ReturnType<typeof target>>[], sha: string) {
  for (const { path, pre, post } of paths) {
    if ((await repo.head()) !== sha) return false
    if (pre.index?.oid !== post.index.oid && !(await repo.pathState.writeIndexIfIdentity(path, pre.index, post.index)))
      return false
    if ((await repo.head()) !== sha) return false
    if (
      (pre.worktree.kind !== "file" || pre.worktree.oid !== post.worktree.oid) &&
      !(await repo.pathState.writeWorktreeIfIdentity(path, pre.worktree, post.worktree))
    )
      return false
  }
  return true
}

// Resume the committed bytes, including thresholds and receipts. Only a
// new annotation or operation calls for another settlement commit.
function resume(
  { head, work, states, base }: Awaited<ReturnType<typeof snapshot>>,
  before?: Record<string, GitPathState>,
) {
  if (!before || head.picture === undefined || head.log === undefined) throw Error("Incomplete agreement save")
  let picture = head.picture
  let log = head.log
  for (const path of ledgerPaths) {
    const prior = before[path]?.worktree
    const current = states.get(path)?.worktree
    if (JSON.stringify(current) === JSON.stringify(prior)) continue
    if (path === AGREEMENTS_LOG_PATH ? work.log === head.log : work.picture === head.picture) continue
    if (path === AGREEMENTS_LOG_PATH && work.log && !parseLog(work.log).bad.length) {
      const combined = union(head, head, { log: work.log, picture: head.picture })
      if (combined.log && combined.log !== head.log) {
        log = combined.log
        continue
      }
    }
    if (path === AGREEMENTS_PATH && base && work.picture && work.picture.length > base.length) {
      picture = restampContent(picture, picture + work.picture.slice(base.length), undefined)
      continue
    }
    throw new Error("Keep working changes to " + path + ". Commit or restore the file before retrying.")
  }
  return log === head.log ? { log, picture } : renderChange({ log, picture }, { ops: [] })
}

type Change<T> = (before: Images) => Promise<{ value: T; images?: RequiredImages; message: string; receipt?: boolean }>

const recoveryMessage = "Settle working agreements\n\nOmo-Writer: recovery"

// Caller holds memory-write for the whole operation, including ordinary facts planning or sync capture.
export async function settleLedger(dir: string, marker = markerPath(dir)) {
  const repo = new GitMemoryRepo({ dir, agentId: "agreements" })
  if (!existsSync(marker) && !existsSync(marker + ".tmp") && !(await repo.status(ledgerPaths)).trim()) return
  await publish(repo, { agentId: repo.agentId, authorName: "Memory recovery" }, undefined, undefined, { marker })
}

export async function publish<T>(
  repo: GitMemoryRepo,
  author: GitCommitAuthor,
  change?: Change<T>,
  released?: string,
  { after, marker = markerPath(repo.dir) }: { after?: AfterWrite; marker?: string } = {},
) {
  if (change) await settleLedger(repo.dir, marker)
  await repo.prepareWrite()
  await repo.statusAfterSwapRecovery()
  for (let attempt = 0; attempt < 3; attempt++) {
    const parent = await repo.head()
    if (!parent) throw new Error("Missing agreement HEAD")
    const pending = await pendingSave(marker, parent)
    const input = await snapshot(repo, parent, pending?.current.before[AGREEMENTS_PATH])
    const { head, index, work, states, verify } = input
    const foreign = unownedStaging(input, pending)
    if (foreign.length) {
      if ((await repo.head()) !== parent) continue
      throw new Error(
        "Keep staged changes to agreements: " + foreign.join(", ") + ". Commit or unstage them before retrying.",
      )
    }
    let intake: RequiredImages | undefined
    if (!change && !pending) {
      const text = withMissingReceipts(head, work)
      if (!text) return
      const before = union(head, index, work)
      const file = states.get(AGREEMENTS_PATH)?.worktree
      if (ledgerInput(before).migration.length) intake = renderChange(before, { ops: [] })
      else if (file?.kind === "file") {
        const oid = await repo.pathState.hashWorktreeBlob(encodeLedgerBytes(text), true)
        if (!(await verify()) || (await repo.head()) !== parent) continue
        if (!(await repo.pathState.writeWorktreeIfIdentity(AGREEMENTS_PATH, file, { ...file, oid }))) continue
        return
      }
    }
    const result = await change?.(union(head, index, work, released))
    const images = result ? result.images : (intake ?? resume(input, pending?.current.before))
    if (!images) {
      if (!(await verify()) || (await repo.head()) !== parent) continue
      return { value: result?.value, sha: undefined, affectedPaths: [] }
    }
    const paths = [
      await target(repo, AGREEMENTS_PATH, states.get(AGREEMENTS_PATH), images.picture),
      await target(repo, AGREEMENTS_LOG_PATH, states.get(AGREEMENTS_LOG_PATH), images.log),
    ]
    let sha = parent
    const affectedPaths = ledgerPaths.filter((path) =>
      path === AGREEMENTS_LOG_PATH ? images.log !== head.log : images.picture !== head.picture,
    )
    if (affectedPaths.length || result?.receipt) {
      const stripped = strippedLegacyUserHeader(head.picture, images.picture) ? [AGREEMENTS_PATH] : []
      const message = result?.message ?? recoveryMessage
      sha = await commitTree(
        repo.git,
        parent,
        paths,
        [message, ...provenanceStrippedTrailers(stripped)].join("\n"),
        author,
      )
    }
    if (sha === parent) {
      if (!(await verify()) || (await repo.head()) !== parent) continue
    } else {
      await saveMarker(marker, parent, sha, states, pending, after)
      if (!(await advanceHead(repo.git, sha, parent, verify))) continue
    }
    // A successful update-ref is final. A stopped checkout leaves the marker.
    try {
      const complete = await checkout(repo, paths, sha)
      if (complete && (pending || sha !== parent)) await clearMarker(marker, after)
      if (!complete && !change) continue
    } catch (error) {
      if (!change) throw error
    }
    if (sha !== parent) await runCommitHook((args) => repo.git.result(args), "post-commit").catch(() => undefined)
    return { value: result?.value, sha, affectedPaths }
  }
  throw new Error("Agreement files changed during three write attempts")
}
