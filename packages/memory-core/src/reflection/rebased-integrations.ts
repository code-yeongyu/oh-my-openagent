import { createNodeGitExec, type GitExec } from "../git"
import { STABLE_LOG_OUTPUT } from "../git/stable-log-output"

/** How far back /doctor and memory status look for runs re-applied on a replaced history. */
const SCAN_COMMITS = 500
const GIT_TIMEOUT_MS = 30_000

export interface RebasedIntegration {
  readonly mergeSha: string
  readonly runId: string
  readonly files: readonly string[]
}

/**
 * Merges that landed a run after replaying it onto a replaced history (`Omo-Rebased-From`, #15918), newest
 * first, with the files each one changed. A replaced history can be the owner removing memory on purpose, so
 * these stay visible in /doctor and memory status for the owner to review.
 */
export async function listRebasedIntegrations(
  repoDir: string,
  exec: GitExec = createNodeGitExec(),
): Promise<readonly RebasedIntegration[]> {
  const run = (argv: readonly string[]) => exec.run(argv, { cwd: repoDir, timeoutMs: GIT_TIMEOUT_MS })
  const log = await run([
    ...STABLE_LOG_OUTPUT,
    "log",
    `-${SCAN_COMMITS}`,
    "--merges",
    "--format=%H%x00%(trailers:key=Omo-Rebased-From,valueonly,separator=%x2C)%x00%(trailers:key=Omo-Run,valueonly,separator=%x2C)%x1e",
    "HEAD",
  ])
  if (log.code !== 0) return []
  const found: RebasedIntegration[] = []
  for (const record of log.stdout.split("\x1e")) {
    const [mergeSha, rebasedFrom, runId] = record.trim().split("\0")
    if (mergeSha === undefined || mergeSha === "" || !rebasedFrom?.trim()) continue
    const changed = await run(["diff", "--name-only", "-z", `${mergeSha}^1`, mergeSha])
    found.push({
      mergeSha,
      runId: runId?.trim() ?? "",
      files: changed.code === 0 ? changed.stdout.split("\0").filter(Boolean) : [],
    })
  }
  return found
}

export function describeRebasedIntegration(record: RebasedIntegration): string {
  return `a memory run was re-applied on top of a replaced history: ${record.files.join(", ")} (merge ${record.mergeSha.slice(0, 10)}, run ${record.runId})`
}
