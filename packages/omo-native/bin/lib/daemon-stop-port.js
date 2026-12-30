import { setTimeout as sleep } from "node:timers/promises"
import { canonicalAgentDir } from "./agent-dir.js"
import { engineHostCall } from "./engine-host-call.js"
import { parseEngineLine } from "./daemon-inventory.js"

// The launcher supplies its existing engine; the SDK entry uses the same
// read-only resolution as a host command. Neither path calls ensure.
export function stopHostPort(run, env, agentDir, onDiagnostic) {
  const call = (verb, request) => {
    const args = ["host", verb, "--json"]
    if (request.socket !== undefined) args.push("--socket", request.socket)
    if (request.all) args.push("--all")
    if (request.include_workers || verb === "status") args.push("--include-workers")
    if (request.drain) args.push("--drain")
    if (request.force) args.push("--force")
    const result = run(args, {
      env: {
        ...env,
        OMO_AGENT_DIR: agentDir,
        OMO_CODING_AGENT_DIR: agentDir,
        SENPI_CODING_AGENT_DIR: agentDir,
        PI_CODING_AGENT_DIR: agentDir,
      },
    })
    if (verb === "stop" && result.stderr) onDiagnostic?.(result.stderr)
    return { exitCode: result.exitCode, body: parseEngineLine(result.stdout ?? "") }
  }
  return {
    status: (request) => call("status", request),
    stop: (request) => call("stop", request),
  }
}

export function liveDaemonPorts({ env, home, agentDir }) {
  const state = agentDir === undefined ? env : { ...env, OMO_CODING_AGENT_DIR: agentDir }
  return {
    host: stopHostPort(engineHostCall, state, canonicalAgentDir(state, home)),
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
