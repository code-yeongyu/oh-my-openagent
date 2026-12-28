import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { DEVICE_IDENTITY_FILE } from "./background-setup.ts"
import { type RunCommand, runCommand } from "./run-command.ts"
import { compareVersions, isSemver } from "./release/version.ts"

// An adoption that stopped half way leaves the second one; the service completes nothing from it, but it names the device.
const IDENTITY_FILES = [DEVICE_IDENTITY_FILE, "device-identity.pending"]

const PROGRAM = /^omo-device-service(-[a-z0-9-]+)?(\.exe)?$/

/** The newest device service program under `<state dir>/bin/<version>`. */
const installedProgram = (stateDir: string): string | undefined => {
  const bin = join(stateDir, "bin")
  if (!existsSync(bin)) return undefined
  const versions = readdirSync(bin)
    .filter(isSemver)
    .sort((a, b) => compareVersions(b, a))
  for (const version of versions) {
    const name = readdirSync(join(bin, version)).find((file) => PROGRAM.test(file))
    if (name !== undefined) return join(bin, version, name)
  }
  return undefined
}

/**
 * omo#17814: a service that did not run during the sign-out would name the signed-out device again at its next start.
 * Its own program erases that: it takes the owner lock first, so it never erases under a service that runs after all,
 * and it knows everything an adoption leaves behind. When it cannot, one line names the next step.
 */
export const forgetStoppedService = async (options: {
  readonly stateDir: string
  readonly log?: (line: string) => void
  readonly run?: RunCommand
}): Promise<"forgotten" | "not_running"> => {
  const { stateDir, log } = options
  const left = IDENTITY_FILES.map((file) => join(stateDir, file)).filter((path) => existsSync(path))
  if (left.length === 0) return "not_running"
  const kept = "OmO device service: it still holds the device you signed out."
  const program = installedProgram(stateDir)
  if (program === undefined) {
    log?.(`${kept} Its program is not installed; delete ${left.map((path) => JSON.stringify(path)).join(" and ")}.`)
    return "not_running"
  }
  const result = await (options.run ?? runCommand)([program, "forget", "--state-dir", stateDir])
  if (result.exitCode === 0) return "forgotten"
  const reason = result.output.trim().split(/\r?\n/)[0] || `exit ${result.exitCode}`
  log?.(`${kept} (${reason}) Restart this computer, then run: "${program}" forget --state-dir "${stateDir}"`)
  return "not_running"
}
