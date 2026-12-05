import { join } from "node:path"
import {
  adoptedEngineTrust,
  buildTrustLaunchEnvironment,
  type EngineTrustMarker,
} from "@code-yeongyu/senpi/engine-trust"
import { canonicalAgentDir } from "./bin/lib/agent-dir.js"
import { propagateResult, runChild } from "./bin/lib/child-process.js"
import { observedLaunch, RAW_HOST_LAUNCH_ENV, withProductLaunchSpec } from "./bin/lib/host-launch.js"
import { withPinnedColdStart } from "./bin/lib/pinned-session-host.js"
import { capturedStdoutHandoffFor, PRIVATE_FDS_ENV } from "./bin/lib/private-fd-table.js"

/** #15263: the launch profile of the primary a host ensure, handoff or `omo daemon run|handoff` left serving. */
export const observeCompiledHost = async (socket: string, timeout: number, options: { keyRoot: string }) =>
  (await import("@code-yeongyu/senpi/host-probe")).observeProtocolInfo(socket, timeout, options)

/**
 * The environment of an engine child: it receives the generation this process adopted, so its trust stage adopts it
 * instead of importing again and re-executing (#15696).
 */
export function adoptedTrustLaunchEnvironment(
  env: NodeJS.ProcessEnv,
  marker: EngineTrustMarker | undefined = adoptedEngineTrust(),
): NodeJS.ProcessEnv {
  return marker === undefined
    ? env
    : buildTrustLaunchEnvironment(env, { marker, hop: false, platform: process.platform })
}

type OperatorHostLaunchSeams = {
  readonly env?: NodeJS.ProcessEnv
  readonly pid?: number
  readonly marker?: EngineTrustMarker
  readonly run?: typeof runChild
  readonly propagate?: typeof propagateResult
  readonly observe?: (socket: string, timeout: number, options: { keyRoot: string }) => Promise<unknown>
}

/**
 * The compiled launcher runs the engine's own `host ensure|handoff` on the operator socket as one marked child and
 * answers with the observed launch profile of the host that child left serving (#15263).
 */
export async function launchOperatorHost(
  args: string[],
  execDir: string,
  seams: OperatorHostLaunchSeams = {},
): Promise<{ exitCode: number; stdout: string }> {
  const env = seams.env ?? process.env
  const pluginRoot = join(execDir, "plugin")
  // #15401: on a machine with the pinned session host unit, the host this launch starts is the pinned one.
  const launchEnv = withPinnedColdStart(
    { ...adoptedTrustLaunchEnvironment(env, seams.marker), [RAW_HOST_LAUNCH_ENV]: String(seams.pid ?? process.pid) },
    canonicalAgentDir(env),
  )
  const launchArgs = withProductLaunchSpec(args, pluginRoot)
  const child = await (seams.run ?? runChild)(
    process.execPath,
    import.meta.url.startsWith("file:") && process.argv[1]?.endsWith("/compile-entry.ts")
      ? [process.argv[1], ...launchArgs]
      : launchArgs,
    { ...capturedStdoutHandoffFor(launchEnv, env[PRIVATE_FDS_ENV]), captureStdout: true },
  )
  ;(seams.propagate ?? propagateResult)(child)
  return observedLaunch(
    { exitCode: child.status ?? 1, stdout: child.stdout },
    { args, pluginRoot, agentDir: canonicalAgentDir(), observe: seams.observe ?? observeCompiledHost },
  )
}
