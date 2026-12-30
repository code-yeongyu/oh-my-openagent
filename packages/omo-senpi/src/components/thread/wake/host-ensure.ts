import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"

import { withPinnedColdStart } from "../../../../../omo-native/bin/lib/pinned-session-host.js"
import { type resolveSenpiLaunch, withoutForeignPackageDirEnv } from "../../memory/worker/senpi-command"
import { resolveHostEnsureLaunch } from "./installed-launcher"

export type EngineLauncher = ReturnType<typeof resolveSenpiLaunch>

/**
 * Why the engine's host ensure did not start the operator host (omo#14376): no engine CLI to ask, or the CLI's ensure
 * failed (`exit`: its exit code, or the spawn error's code such as a timeout). Absent when the ensure ran.
 */
export type HostEnsureFailure = {
  readonly reason: "no_engine_cli" | "ensure_failed"
  readonly exit?: string
}

/** The operator host ensure the thread tools run before a live view; its failure names why no host was started. */
export type HostEnsure = () => Promise<HostEnsureFailure | undefined>

const HOST_ENSURE_TIMEOUT_MS = 60_000

/**
 * The engine CLI's refusals that mean a host is on the socket and another process owns it (#15435): the pidfile names
 * another live writer, or the host is busy, stalled or stopping. Invariant I1 forbids this engine touching a host it
 * did not start, and its owner (`omo daemon`'s ensure) tends it; the carrier attaches to it, so these are no failure of
 * the carrier's ensure.
 */
const OWNED_ELSEWHERE = new Set(["foreign_writer", "host_busy", "host_stalled", "host_stopping", "host_unresponsive"])

function refusalReason(stdout: string): string | undefined {
  try {
    const answer = JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as { action?: unknown; reason?: unknown }
    return answer.action === "refuse" && typeof answer.reason === "string" ? answer.reason : undefined
  } catch {
    return undefined
  }
}

export type EngineHostEnsureOptions = {
  readonly env: Readonly<Record<string, string | undefined>>
  /** The operator host's socket, the one `thread_create` opens on (`resolveThreadSocket`). */
  readonly socket: string
  /** The agent directory the ensured host serves, named to it as `omo daemon`'s own ensure names it. */
  readonly agentDir: string
  /** `task.host_idle_exit_ms`: the host idle exit the user configured; absent, the launch spec's default runs. */
  readonly idleExitMs?: () => number | undefined
  /** omo's `daemon-launch-spec.json` (the engine's own spec format); it ships beside the extension bundles. */
  readonly launchSpecPath?: string
  readonly launch?: () => EngineLauncher
  readonly warn: (line: string) => void
}

/**
 * The spec beside the built extension bundle, falling back to the plugin's tracked spec from the source tree (as the
 * sibling components do, `dag-sdk-root-provisioning` and `ast-grep`), so a dev or source-mode run hands the CLI a real
 * file instead of the unbuilt packaged path.
 */
function resolveLaunchSpecPath(importerUrl: string = import.meta.url): string {
  const packaged = fileURLToPath(new URL("../daemon-launch-spec.json", importerUrl))
  if (existsSync(packaged)) return packaged
  const sourceTree = fileURLToPath(new URL("../../../../plugin/daemon-launch-spec.json", importerUrl))
  return existsSync(sourceTree) ? sourceTree : packaged
}

/**
 * The env `omo daemon`'s own ensure runs with (`hostCommandEnvironment`): the agent dir is named, and a configured host
 * idle exit rides along instead of the launch spec's default.
 */
function hostCommandEnvironment(
  env: Readonly<Record<string, string | undefined>>,
  agentDir: string,
  idleExitMs: number | undefined,
): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = { ...env, OMO_AGENT_DIR: agentDir }
  if (typeof idleExitMs === "number" && Number.isFinite(idleExitMs) && idleExitMs > 0)
    result.SENPI_RPC_HOST_IDLE_EXIT_MS = String(Math.trunc(idleExitMs))
  return withPinnedColdStart(result, agentDir)
}

/**
 * The carrier's host ensure (owner ruling 2026-11-14: the device's daemon being up is enough). It asks the engine CLI
 * that runs this session, `host ensure --policy never`: a running host is reused whatever its build, and one is started
 * from omo's launch spec only when nothing answers. It never throws: the open that follows tells whether a host is there,
 * and a failed ensure answers why, so a call that then finds no host can say the host could not be started. A host
 * another process owns is no failure: the engine attaches to it, and says so once per change of state (#15435).
 */
export function engineHostEnsure(options: EngineHostEnsureOptions): HostEnsure {
  let ownedElsewhere: string | undefined
  return async () => {
    let launch: EngineLauncher
    try {
      launch = (options.launch ?? (() => resolveHostEnsureLaunch({ ...options.env })))()
    } catch (error) {
      options.warn(`thread wake: no engine CLI to ensure the operator host: ${String(error)}`)
      return { reason: "no_engine_cli" }
    }
    const specPath = options.launchSpecPath ?? resolveLaunchSpecPath()
    const args = [
      ...launch.prefixArgs,
      ...["host", "ensure", "--launch-spec", specPath, "--socket", options.socket, "--policy", "never", "--json"],
    ]
    const failure = await new Promise<
      { readonly exit: string; readonly line: string; readonly refusal?: string } | undefined
    >((done) => {
      execFile(
        launch.command,
        args,
        {
          env: withoutForeignPackageDirEnv(
            hostCommandEnvironment(options.env, options.agentDir, options.idleExitMs?.()),
            launch,
          ),
          timeout: HOST_ENSURE_TIMEOUT_MS,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
        },
        (error, stdout) => {
          if (error === null) return done(undefined)
          const line = String(stdout).trim()
          const refusal = refusalReason(line)
          done({
            exit: String(error.code ?? error.signal ?? "error"),
            line,
            ...(refusal === undefined ? {} : { refusal }),
          })
        },
      )
    })
    if (failure?.refusal !== undefined && OWNED_ELSEWHERE.has(failure.refusal)) {
      if (failure.refusal !== ownedElsewhere)
        options.warn(
          `thread wake: the operator host is owned by another process (${failure.refusal}); the engine attaches to it and leaves it to its owner: ${failure.exit} ${failure.line}`,
        )
      ownedElsewhere = failure.refusal
      return undefined
    }
    ownedElsewhere = undefined
    if (failure === undefined) return undefined
    options.warn(`thread wake: the engine did not ensure the operator host: ${failure.exit} ${failure.line}`)
    return { reason: "ensure_failed", exit: failure.exit }
  }
}
