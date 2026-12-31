import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { spawnWithWindowsHide } from "../../shared/spawn-with-windows-hide"
import { legacyOmoBins, resolveOmoBinEnvironment, samePath, scanOmoBins } from "./legacy-omo-bin"
import type { OmoBinEntry, OmoBinEnvironment } from "./legacy-omo-bin"
import { repairLegacyOmoBins } from "./repair-legacy-omo-bin"
import { verifyOmoCommand } from "./verify-omo-command"
import type { OmoVersionProbe } from "./verify-omo-command"
import { NATIVE_SETUP_COMMAND, resolveNativeInstallPlan } from "./plan"
import type { NativeInstallPlan } from "./plan"

export interface NativeInstallSpawnResult {
  readonly exitCode: number
  readonly stderr?: string
}

export type NativeInstallSpawn = (command: string, args: readonly string[]) => Promise<NativeInstallSpawnResult>

export interface NativeInstallDependencies {
  readonly spawn: NativeInstallSpawn
  readonly environment: OmoBinEnvironment
  readonly probeVersion: OmoVersionProbe
  readonly homeDir: string
}

export interface NativeInstallFailure {
  readonly reason: string
  readonly manualCommand: string
}

export interface NativeInstallOutcome {
  readonly ok: boolean
  /** The installed `omo` answered with its version. */
  readonly verified: boolean
  /** That `omo`; set only when `verified`, so onboarding never runs a bare `omo` lookup. */
  readonly omoBinPath?: string
  /** What finishes onboarding: the full path while another `omo` comes first on PATH. */
  readonly setupCommand: string
  readonly plan: NativeInstallPlan
  readonly notes: readonly string[]
  readonly warnings: readonly string[]
  readonly failure?: NativeInstallFailure
}

function describeExit(result: NativeInstallSpawnResult): string {
  const stderr = result.stderr?.trim()
  const head = `the install script exited with code ${result.exitCode}`
  return stderr ? `${head}: ${stderr.split("\n").slice(-3).join(" ")}` : head
}

export async function runNativeInstall(
  dependencies: NativeInstallDependencies = defaultNativeInstallDependencies(),
): Promise<NativeInstallOutcome> {
  const { environment } = dependencies
  const plan = resolveNativeInstallPlan(environment.isWindows)
  const failed = (reason: string): NativeInstallOutcome => ({
    ok: false,
    verified: false,
    setupCommand: NATIVE_SETUP_COMMAND,
    plan,
    notes: [],
    warnings: [],
    failure: { reason, manualCommand: plan.manualCommand },
  })

  try {
    const result = await withScriptFile(plan.script, (path) =>
      dependencies.spawn(plan.command, [...plan.args, path, ...plan.scriptArgs]),
    )
    if (result.exitCode !== 0) return failed(describeExit(result))
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error))
  }

  const verification = await verifyOmoCommand(dependencies)
  if (!verification.ok) {
    const { warnings } = verification
    return { ok: true, verified: false, setupCommand: NATIVE_SETUP_COMMAND, plan, notes: [], warnings }
  }
  const { binPath } = verification
  // A pre-rename release owns a global `omo` that can come first on PATH. It goes only now that another omo works.
  const repair = repairLegacyOmoBins(legacyOmoBins(scanOmoBins(environment)), { isWindows: environment.isWindows })
  const first = scanOmoBins(environment).find((entry) => entry.onPath)
  const inFront = first === undefined || samePath(first.binPath, binPath, environment.isWindows) ? undefined : first
  return {
    ok: true,
    verified: true,
    omoBinPath: binPath,
    setupCommand: inFront === undefined ? NATIVE_SETUP_COMMAND : `${binPath} setup`,
    plan,
    notes: [...verification.notes, ...repair.notes],
    warnings: inFront === undefined ? repair.warnings : [...repair.warnings, inFrontWarning(inFront, binPath)],
  }
}

/** Runs `use` with the full path of the script in a new directory only this user can enter, and removes it afterwards. */
async function withScriptFile<T>(script: NativeInstallPlan["script"], use: (path: string) => Promise<T>): Promise<T> {
  const directory = mkdtempSync(join(resolve(tmpdir()), "omo-install-"))
  try {
    const path = join(directory, script.fileName)
    writeFileSync(path, script.text, { mode: 0o600, flag: "wx" })
    return await use(path)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

/** Another `omo` is not this installer's to remove, so it says which one runs and what takes it away. */
function inFrontWarning(entry: OmoBinEntry, binPath: string): string {
  const owner =
    entry.packageName === null ? "" : ` (${[entry.packageName, entry.packageVersion].filter(Boolean).join("@")})`
  const cure =
    entry.packageName === "omo-ai"
      ? "Remove that package with bun remove -g omo-ai (or npm uninstall -g omo-ai), then delete the file if it is still there"
      : "Remove it, or put the new one first on PATH"
  return `Typing omo still starts ${entry.binPath}${owner}, not the new ${binPath}. ${cure}.`
}

export function nativeInstallSuccessLine(outcome: Pick<NativeInstallOutcome, "verified" | "setupCommand">): string {
  if (!outcome.verified)
    return `OmO Native installed, but its omo did not answer. See above, then run ${outcome.setupCommand}.`
  return `OmO Native installed. Run ${outcome.setupCommand} to finish onboarding.`
}

export function nativeInstallFailureLines(failure: NativeInstallFailure): readonly string[] {
  return [
    `OmO Native install failed: ${failure.reason}`,
    `Install it yourself with: ${failure.manualCommand}`,
    `Then run ${NATIVE_SETUP_COMMAND}.`,
  ]
}

function defaultNativeInstallDependencies(): NativeInstallDependencies {
  const homeDir = userHomeDir()
  return {
    environment: resolveOmoBinEnvironment({ env: process.env, platform: process.platform, homeDir }),
    homeDir,
    spawn: async (command, args) => {
      const proc = spawnWithWindowsHide([command, ...args], {
        cwd: homeDir,
        env: process.env,
        stdout: "inherit",
        stderr: "inherit",
      })
      return { exitCode: await proc.exited }
    },
    probeVersion: async (command, args) => {
      const proc = spawnWithWindowsHide([command, ...args], {
        cwd: homeDir,
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
      })
      const stdout = proc.stdout === undefined ? "" : await new Response(proc.stdout).text()
      return { exitCode: await proc.exited, stdout }
    },
  }
}
