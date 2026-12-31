import type { GitMemoryRepo, GitPathState } from "../git"
import type { FactsRecoveryPath } from "../facts/mutation-plan"
import { sameIdentity } from "../facts/recovery-ownership"
import type { Images, RequiredImages } from "./images"
import { AGREEMENTS_LOG_PATH, AGREEMENTS_PATH, ledgerPaths } from "./types"

export { ledgerPaths }

export type Surface = ReadonlyMap<string, GitPathState>

export async function readImages(repo: GitMemoryRepo, states: Surface): Promise<Images> {
  const read = async (path: string) => {
    const state = states.get(path)?.worktree
    return state?.kind === "file" ? repo.pathState.readBlob(state.oid) : undefined
  }
  return { log: await read(AGREEMENTS_LOG_PATH), picture: await read(AGREEMENTS_PATH) }
}

export async function planPath(
  repo: GitMemoryRepo,
  path: string,
  pre: GitPathState,
  value: string,
): Promise<FactsRecoveryPath> {
  const worktreeOid = await repo.pathState.hashWorktreeBlob(value, true)
  const indexOid = await repo.pathState.hashIndexBlob(path, value, true)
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
