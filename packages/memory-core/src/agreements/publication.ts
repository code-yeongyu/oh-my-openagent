import { runCommitHook } from "../git/commit-hook"
import { GitMemoryRepo, type GitCommitAuthor, type GitPathState } from "../git"
import { advanceHead, commitTree } from "../git/private-tree"
import { provenanceStrippedTrailers, strippedLegacyUserHeader } from "../tools/claim-frontmatter"
import { decodeLedgerBytes, encodeLedgerBytes } from "./bytes"
import { parseLsTreeBlobs } from "../git/repo-tree"
import { parseLog } from "./ops"
import { stagedPictureEdit } from "./picture"
import { settleImages, stale, union, type Images, type RequiredImages } from "./images"
import { AGREEMENTS_LOG_PATH, AGREEMENTS_PATH, ledgerPaths } from "./types"

export async function readImage(repo: GitMemoryRepo, oid?: string) {
  return oid ? decodeLedgerBytes(await repo.pathState.readBlobBytes(oid)) : undefined
}

async function snapshot(repo: GitMemoryRepo, parent: string) {
  const tree = await repo.lsTreeBlobs(parent)
  const states = await repo.pathState.captureAll(ledgerPaths)
  const cache = new Map<string, string | undefined>()
  async function read(oid?: string) {
    if (oid && !cache.has(oid)) cache.set(oid, await readImage(repo, oid))
    return oid ? cache.get(oid) : undefined
  }
  async function images(oid: (path: string) => string | undefined) {
    return { log: await read(oid(AGREEMENTS_LOG_PATH)), picture: await read(oid(AGREEMENTS_PATH)) }
  }
  const head = await images((path) => tree.find((entry) => entry.path === path)?.oid)
  const index = await images((path) => states.get(path)?.index?.oid)
  const work = await images((path) => {
    const file = states.get(path)?.worktree
    return file?.kind === "file" ? file.oid : undefined
  })
  const verify = async () => {
    const now = await repo.pathState.captureAll(ledgerPaths)
    return ledgerPaths.every((path) => JSON.stringify(now.get(path)) === JSON.stringify(states.get(path)))
  }
  return { head, index, work, states, verify }
}

async function target(repo: GitMemoryRepo, path: string, pre: GitPathState | undefined, text: string) {
  if (!pre) throw new Error("Missing ledger input")
  const oid = await repo.pathState.hashWorktreeBlob(encodeLedgerBytes(text), true)
  const mode = process.platform === "win32" ? 0o644 : pre.worktree.kind === "file" ? pre.worktree.mode & 0o700 : 0o600
  const index = { mode: pre.index?.mode ?? "100644", oid }
  const worktree = { kind: "file" as const, mode, oid }
  return { path, pre, post: { index, worktree } }
}

async function checkout(repo: GitMemoryRepo, paths: Awaited<ReturnType<typeof target>>[]) {
  // Finish the picture first. A missing log line continues to trigger settlement until the last setter.
  for (const { path, pre, post } of paths) {
    if (pre.index?.oid !== post.index.oid && !(await repo.pathState.writeIndexIfIdentity(path, pre.index, post.index)))
      return false
    if (
      (pre.worktree.kind !== "file" || pre.worktree.oid !== post.worktree.oid) &&
      !(await repo.pathState.writeWorktreeIfIdentity(path, pre.worktree, post.worktree))
    )
      return false
  }
  return true
}

type Change<T> = (before: Images) => Promise<{ value: T; images?: RequiredImages; message: string; receipt?: boolean }>

const recoveryMessage = "Settle working agreements\n\nOmo-Writer: recovery"

// Recovery can itself stop before checkout. Walk back only through single-parent
// settlement commits touching the ledger, never through ordinary history.
async function previousPicture(repo: GitMemoryRepo, tip: string, oid?: string) {
  let sha = tip
  for (;;) {
    const tree = await repo.git.result(["ls-tree", "-z", sha + "^", "--", AGREEMENTS_PATH])
    if (tree.code !== 0) return false
    if (parseLsTreeBlobs(tree.stdout)[0]?.oid === oid) return true
    const commit = (await repo.git.run(["cat-file", "commit", sha])).stdout
    const [header] = commit.split("\n\n", 1)
    const parents = header?.match(/^parent [a-f0-9]+$/gm)
    if (parents?.length !== 1 || !parents[0]) return false
    const message = commit.slice(commit.indexOf("\n\n") + 2).trimEnd()
    const stripped = provenanceStrippedTrailers([AGREEMENTS_PATH])
    if (message !== recoveryMessage && message !== [recoveryMessage, ...stripped].join("\n")) return false
    const parent = parents[0].slice(7)
    const diff = await repo.git.run(["diff", "--name-only", "--no-renames", "-z", parent, sha, "--"])
    if (!diff.stdout || diff.stdout.split("\0").some((path) => path && !ledgerPaths.includes(path))) return false
    sha = parent
  }
}

// Caller holds memory-write for the whole operation, including ordinary facts planning or sync capture.
export async function settleLedger(dir: string) {
  const repo = new GitMemoryRepo({ dir, agentId: "agreements" })
  if (!(await repo.status(ledgerPaths)).trim()) return
  await publish(repo, { agentId: repo.agentId, authorName: "Memory recovery" })
}

export async function publish<T>(repo: GitMemoryRepo, author: GitCommitAuthor, change?: Change<T>, released?: string) {
  if (change) await settleLedger(repo.dir)
  await repo.prepareWrite()
  await repo.statusAfterSwapRecovery()
  for (let attempt = 0; attempt < 3; attempt++) {
    const parent = await repo.head()
    if (!parent) throw new Error("Missing agreement HEAD")
    const { head, index, work, states, verify } = await snapshot(repo, parent)
    if (!change && !stale(head, index) && !stale(head, work)) return
    // A stopped checkout can leave an older log prefix and the same annotations
    // in both copies. The union carries those forward, but not index-only prose.
    const foreignLog =
      index.log !== head.log &&
      index.log &&
      (change || !head.log?.startsWith(index.log)) &&
      parseLog(index.log).bad.length
    const foreignPicture =
      index.picture !== head.picture &&
      (released === undefined || index.picture !== released) &&
      stagedPictureEdit(index.picture, head.picture, work.picture) &&
      (change || !(await previousPicture(repo, parent, states.get(AGREEMENTS_PATH)?.index?.oid)))
    if (foreignLog || foreignPicture) {
      if ((await repo.head()) !== parent) continue
      throw new Error("Keep staged changes to agreements. Commit or unstage them before retrying.")
    }
    const before = union(head, index, work, released)
    const result = await change?.(before)
    const images = result ? result.images : settleImages(head, before)
    if (!images) {
      if (!(await verify()) || (await repo.head()) !== parent) continue
      return { value: result?.value, sha: undefined }
    }
    const paths = [
      await target(repo, AGREEMENTS_PATH, states.get(AGREEMENTS_PATH), images.picture),
      await target(repo, AGREEMENTS_LOG_PATH, states.get(AGREEMENTS_LOG_PATH), images.log),
    ]
    let sha = parent
    if (images.log !== head.log || images.picture !== head.picture || result?.receipt) {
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
    if (await moveHeadAndCheckout(repo, parent, sha, paths, verify, !change)) return { value: result?.value, sha }
  }
  throw new Error("Agreement files changed during three write attempts")
}

async function moveHeadAndCheckout(
  repo: GitMemoryRepo,
  parent: string,
  sha: string,
  paths: Awaited<ReturnType<typeof target>>[],
  verify: () => Promise<boolean>,
  settling: boolean,
) {
  if (sha === parent) {
    if (!(await verify()) || (await repo.head()) !== parent) return false
  } else if (!(await advanceHead(repo.git, sha, parent, verify))) return false
  // HEAD is authoritative from here. A failed checkout cannot undo this decision.
  const complete = await checkout(repo, paths).catch((error: unknown) => {
    if (settling) throw error
    return false
  })
  if (sha !== parent) await runCommitHook((args) => repo.git.result(args), "post-commit").catch(() => undefined)
  return !settling || complete
}
