import { setTimeout as sleep } from "node:timers/promises"
import { canonicalAgentDir } from "./agent-dir.js"
import { engineHostCall, waitingEngineHostCall } from "./engine-host-call.js"
import { parseEngineLine } from "./daemon-inventory.js"
import { HOST_STATUS_RAW_ENV } from "./host-status-args.js"

// The launcher supplies its existing engine; the SDK entry uses the same
// read-only resolution as a host command. Neither path calls ensure.
export function stopHostPort(run, env, agentDir, onDiagnostic, runWaiting = run) {
  const call = async (verb, request, wait) => {
    const args = ["host", verb, "--json"]
    if (request.socket !== undefined) args.push("--socket", request.socket)
    if (request.all) args.push("--all")
    if (request.include_workers || verb === "status") args.push("--include-workers")
    if (request.drain) args.push("--drain")
    if (request.force) args.push("--force")
    const invoke = wait ? runWaiting : run
    const result = await invoke(args, {
      ...(wait && { wait }),
      env: {
        ...env,
        // Compiled status --all otherwise runs a second CLI to enrich TUI rows.
        ...(wait && verb === "status" && request.all && { [HOST_STATUS_RAW_ENV]: "1" }),
        OMO_AGENT_DIR: agentDir,
        OMO_CODING_AGENT_DIR: agentDir,
        SENPI_CODING_AGENT_DIR: agentDir,
        PI_CODING_AGENT_DIR: agentDir,
      },
    })
    if (result.timedOut) return { exitCode: 1, timedOut: true }
    if (verb === "stop" && result.stderr) onDiagnostic?.(result.stderr)
    return { exitCode: result.exitCode, body: parseEngineLine(result.stdout ?? "") }
  }
  return {
    status: (request, wait = undefined) => call("status", request, wait),
    stop: (request, wait = undefined) => call("stop", request, wait),
  }
}

export function liveDaemonPorts({ env, home, agentDir }) {
  const state = agentDir === undefined ? env : { ...env, OMO_CODING_AGENT_DIR: agentDir }
  return {
    host: stopHostPort(engineHostCall, state, canonicalAgentDir(state, home), undefined, waitingEngineHostCall),
    clock: {
      now: Date.now,
      sleep: async (ms, signal) => {
        try {
          await sleep(ms, undefined, { signal })
        } catch (error) {
          if (!signal?.aborted) throw error
        }
      },
    },
  }
}
