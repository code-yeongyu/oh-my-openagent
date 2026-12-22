// Locates the debug engine binary the scenarios drive, building it once per run. `--engine`
// on the driver's own command line names a binary instead and nothing is built.
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = fileURLToPath(new URL("../../../../..", import.meta.url))

function targetDir(): string {
  const fromEnv = process.env.CARGO_TARGET_DIR
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv
  const asked = spawnSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], {
    encoding: "utf8",
  })
  if (asked.status === 0) {
    const workspace = JSON.parse(asked.stdout) as { target_directory?: string }
    if (workspace.target_directory !== undefined) return workspace.target_directory
  }
  return join(REPO_ROOT, "target")
}

function build(what: readonly string[], output: string): string {
  const built = spawnSync("cargo", ["build", ...what, "--locked"], { stdio: "inherit" })
  if (built.status !== 0) throw new Error(`cargo build ${what.join(" ")} --locked failed`)
  const binary = join(targetDir(), "debug", output)
  if (!existsSync(binary)) throw new Error(`cargo built no ${binary}`)
  return binary
}

/** Builds the engine once and returns the path of its debug binary. */
export function engineBinary(explicit: string | undefined): string {
  return explicit ?? build(["-p", "omo-computer-engine"], "omo-computer-engine")
}

/** Builds the live-session example once and returns its path. */
export function liveSessionBinary(): string {
  return build(["-p", "omo-computer-backend-x11", "--example", "live_session"], join("examples", "live_session"))
}
