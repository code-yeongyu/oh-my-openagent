import { closeSync, lstatSync, openSync } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"
import type { RunLaunchManifest } from "./run-artifacts"

/** The run directory is unique to the run, but retries reuse it. Either clock can fire first.
 * Publish before signalling: an empty file is complete at exclusive creation, even if the
 * writer dies before the other process gets CPU. The marker contains no PID or signal target. */
export function supervisorDeadline(runDir: string, manifest: Pick<RunLaunchManifest, "attempt" | "hardDeadlineAt">) {
  const path = join(runDir, `deadline-${Number(manifest.attempt ?? 1)}-${Number(manifest.hardDeadlineAt)}.reached`)
  let observed = false
  return {
    record(): void {
      if (observed) return
      try {
        closeSync(openSync(path, "wx", 0o600))
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error
      }
      observed = true
    },
    fired(): boolean {
      observed ||= lstatSync(path, { throwIfNoEntry: false }) !== undefined
      return observed
    },
  }
}
