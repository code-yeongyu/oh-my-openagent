import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { spawnWithWindowsHide } from "../../shared/spawn-with-windows-hide"
import { legacyOmoBins, resolveOmoBinEnvironment, scanOmoBins } from "./legacy-omo-bin"
import type { OmoBinEnvironment } from "./legacy-omo-bin"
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
    plan,
    notes: [],
    warnings: [],
    failure: { reason, manualCommand: plan.manualCommand },
  })

  try {
    const result = await dependencies.spawn(plan.command, plan.args)
    if (result.exitCode !== 0) return failed(describeExit(result))
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error))
  }

  const verification = await verifyOmoCommand(dependencies)
  if (!verification.ok) return { ok: true, verified: false, plan, notes: [], warnings: verification.warnings }
  // A pre-rename release owns a global `omo` that can come first on PATH. It goes only now that another omo works.
  const repair = repairLegacyOmoBins(legacyOmoBins(scanOmoBins(environment)), { isWindows: environment.isWindows })
  return {
    ok: true,
    verified: true,
    omoBinPath: verification.binPath,
    plan,
    notes: [...verification.notes, ...repair.notes],
    warnings: repair.warnings,
  }
}

export function nativeInstallSuccessLine(verified: boolean): string {
  if (!verified) return `OmO Native installed, but its omo did not answer. See above, then run ${NATIVE_SETUP_COMMAND}.`
  return `OmO Native installed. Run ${NATIVE_SETUP_COMMAND} to finish onboarding.`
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
        env: process.env,
        stdout: "inherit",
        stderr: "inherit",
      })
      return { exitCode: await proc.exited }
    },
    probeVersion: async (command, args) => {
      const proc = spawnWithWindowsHide([command, ...args], {
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
      })
      const stdout = proc.stdout === undefined ? "" : await new Response(proc.stdout).text()
      return { exitCode: await proc.exited, stdout }
    },
  }
}
