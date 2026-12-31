import type { GitMemoryRepo, GitPathState } from "../git"
import type { FactsRecoveryPath } from "../facts/mutation-plan"
import { sameIdentity } from "../facts/recovery-ownership"
import { unionLog, type Images, type RequiredImages } from "./images"
import { unionPictures } from "./picture"
import { decodeLedgerBytes, encodeLedgerBytes } from "./bytes"
import { AGREEMENTS_LOG_PATH, AGREEMENTS_PATH, ledgerPaths } from "./types"

export { ledgerPaths }

export type Surface = ReadonlyMap<string, GitPathState>

export async function readImages(repo: GitMemoryRepo, states: Surface): Promise<Images> {
  const read = async (path: string) => {
    const state = states.get(path)?.worktree
    return state?.kind === "file" ? readImage(repo, state.oid) : undefined
  }
  return { log: await read(AGREEMENTS_LOG_PATH), picture: await read(AGREEMENTS_PATH) }
}

export async function readImage(repo: GitMemoryRepo, oid?: string) {
  return oid ? decodeLedgerBytes(await repo.pathState.readBlobBytes(oid)) : undefined
}

export async function readSurfaces(
  repo: GitMemoryRepo,
  head: string,
  states: Surface,
  owned: readonly FactsRecoveryPath[] = [],
  allowPre = true,
): Promise<Images> {
  const tree = await repo.lsTreeBlobs(head)
  const committed = (path: string) => tree.find((entry) => entry.path === path)?.oid
  const staged = await repo.git.run(["diff-index", "--cached", "--name-only", "-z", head, "--", ...ledgerPaths])
  const changed = new Set(staged.stdout.split("\0"))
  for (const path of ledgerPaths) {
    const index = states.get(path)?.index
    const saved = owned.find((entry) => entry.path === path)
    if (
      (!changed.has(path) && index?.oid === committed(path)) ||
      (saved && ((allowPre && sameIdentity(index, saved.pre.index)) || sameIdentity(index, saved.post.index)))
    )
      continue
    if ((await repo.head()) !== head) break
    throw Object.assign(new Error("Keep staged changes to " + path + ". Commit or unstage them before retrying."), {
      waiting: true,
    })
  }
  const work = await readImages(repo, states)
  const committedLog = await readImage(repo, committed(AGREEMENTS_LOG_PATH))
  const index = states.get(AGREEMENTS_LOG_PATH)?.index?.oid
  const stagedLog = index === committed(AGREEMENTS_LOG_PATH) ? undefined : await readImage(repo, index)
  const prefix = committedLog && !committedLog.endsWith("\n") ? committedLog + "\n" : committedLog
  const extended = prefix && work.log?.startsWith(prefix)
  const logs = [extended ? work.log : committedLog, work.log, stagedLog].filter((v) => v !== undefined)
  const log =
    logs.length === 0 ? undefined : logs.every((v) => v === logs[0]) ? logs[0] : unionLog(logs[0] ?? "", logs.slice(1))
  const saved = await readImage(repo, committed(AGREEMENTS_PATH))
  const picture = saved && saved !== work.picture ? unionPictures([work.picture, saved]) : work.picture
  return { log, picture }
}

export async function planPath(
  repo: GitMemoryRepo,
  path: string,
  pre: GitPathState,
  value: string,
): Promise<FactsRecoveryPath> {
  const bytes = ledgerPaths.includes(path) ? encodeLedgerBytes(value) : value
  const worktreeOid = await repo.pathState.hashWorktreeBlob(bytes, true)
  const indexOid = ledgerPaths.includes(path) ? worktreeOid : await repo.pathState.hashIndexBlob(path, bytes, true)
  const mode = process.platform === "win32" ? 0o644 : pre.worktree.kind === "file" ? pre.worktree.mode & 0o700 : 0o600
  return {
    path,
    pre,
    post: {
      index: { mode: pre.index?.mode ?? "100644", oid: indexOid },
      worktree: { kind: "file", mode, oid: worktreeOid },
    },
  }
}

export async function planImages(repo: GitMemoryRepo, states: Surface, images: RequiredImages) {
  const paths: FactsRecoveryPath[] = []
  for (const path of ledgerPaths) {
    const before = states.get(path)
    if (!before) throw new Error("Missing agreement pre-image")
    paths.push(await planPath(repo, path, before, path === AGREEMENTS_PATH ? images.picture : images.log))
  }
  return paths
}

export async function stillMatches(repo: GitMemoryRepo, paths: readonly FactsRecoveryPath[], phase: "pre" | "post") {
  const current = await repo.pathState.captureAll(paths.map((entry) => entry.path))
  return paths.every((entry) => sameIdentity(current.get(entry.path), entry[phase]))
}

export async function sameLedgerInput(repo: GitMemoryRepo, states: Surface): Promise<boolean> {
  const now = await repo.pathState.captureAll(ledgerPaths)
  return ledgerPaths.every((path) => sameIdentity(now.get(path), states.get(path)))
}
