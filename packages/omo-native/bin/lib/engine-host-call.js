import { spawnSync } from "node:child_process"
import { senpiEnvironment } from "./engine-environment.js"
import { preparedSenpi } from "./prepared-senpi.js"
import { ownRuntimeArgs } from "./own-runtime.js"
import { waitingHostCall } from "./waiting-host-call.js"

/**
 * One call into the engine's host CLI. It prints a single JSON line and exits, so the output is
 * captured rather than inherited - `omo daemon` has to read the engine's answer to turn it into
 * an exit code. Only waiting stops opt into cancellable, deadline-bound capture.
 */
function launch(engineArgs, options) {
  const senpi = preparedSenpi()
  const args = [...ownRuntimeArgs(), senpi.cliPath, ...engineArgs]
  const env = senpiEnvironment(senpi.packageRoot, options.env)
  return { args, env }
}

export function waitingEngineHostCall(engineArgs, options) {
  const { args, env } = launch(engineArgs, options)
  return waitingHostCall(args, env, options.wait)
}

export function engineHostCall(engineArgs, options) {
  const { args, env } = launch(engineArgs, options)
  const result = spawnSync(process.execPath, args, {
    encoding: "utf8",
    env,
    windowsHide: true,
  })
  return { exitCode: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}
