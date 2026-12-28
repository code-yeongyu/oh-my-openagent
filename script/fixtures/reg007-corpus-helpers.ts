import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { write } from "../reconcile-release-state"
import { fragment, log, releaseRepo } from "./release-reconciler"
import { type FakeGhFaults, installStaleHeadHook } from "./release-reconciler-gh"

const admissionPath = fileURLToPath(new URL("../../.github/scripts/release-source-admission.sh", import.meta.url))
const SHELL_TIMEOUT_MS = 20_000

export function createCorpusRepo(initial = "5.1.140") {
  const f = releaseRepo(initial)

  function addMergedPr(id: number): string {
    const branch = `feat/pr-${id}`
    f.g("switch", "-qc", branch)
    f.put(fragment(id), `Fixed case ${id}.\n\n<!-- changes-log: ${log} -->\n## 2026-12-19 - Case ${id}\n`)
    f.commit(`feat: implement #${id}`)
    f.g("switch", "-q", "dev")
    f.g("merge", "-q", "--no-ff", "-m", `Merge pull request #${id} from owner/${branch}`, branch)
    return f.g("rev-parse", "HEAD")
  }

  function autoRevertMerge(mergeSha: string, revertPrNum: number): string {
    const branch = `auto-revert/${mergeSha.slice(0, 12)}`
    f.g("switch", "-qc", branch)
    f.g("revert", "-m", "1", "--no-edit", mergeSha)
    f.g("switch", "-q", "dev")
    f.g("merge", "-q", "--no-ff", "-m", `Merge pull request #${revertPrNum} from owner/${branch}`, branch)
    return f.g("rev-parse", "HEAD")
  }

  function setFaults(faults: FakeGhFaults): void {
    installStaleHeadHook(f.root, faults)
  }

  function clearFaults(): void {
    rmSync(join(f.root, "gh-faults.json"), { force: true })
    rmSync(join(f.root, "gh-driver-state.json"), { force: true })
  }

  function restCalls(): string {
    const p = join(f.root, "rest-calls")
    return existsSync(p) ? readFileSync(p, "utf8") : ""
  }

  async function runWriteFast(wake: ReturnType<typeof f.wake>, delays: readonly number[] = [1, 1]): Promise<void> {
    await write(wake.writerInventory, {
      cwd: wake.writerDir,
      env: f.env,
      sleep: async () => {},
      headSyncDelaysMs: delays,
    })
    f.g("fetch", "-q", "origin")
  }

  function admitWithEnv(sha: string, extra: Record<string, string> = {}) {
    return spawnSync("bash", ["-euo", "pipefail", "-c", `source "${admissionPath}" && admit_release_source`], {
      cwd: join(f.root, "seed"),
      encoding: "utf8",
      timeout: SHELL_TIMEOUT_MS,
      env: {
        ...f.env,
        SOURCE_SHA: sha,
        PREPARED_RELEASE_SHA: "",
        RELEASE_CHANNEL: "beta",
        LAZYCODEX_ONLY: "false",
        GITHUB_SHA: sha,
        ...extra,
      },
    })
  }

  return {
    ...f,
    addMergedPr,
    autoRevertMerge,
    setFaults,
    clearFaults,
    restCalls,
    runWriteFast,
    admitWithEnv,
  }
}
