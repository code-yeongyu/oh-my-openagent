import { join } from "node:path"
import { explicitAgentDir, resolveAgentDirOnly } from "@oh-my-opencode/omo-config-core"

/**
 * #15470: an engine run from its own agent directory under `contextFiles.agentDirOnly` gets an LSP daemon of its own:
 * its state lives under that agent directory (unless the embedder already chose a directory) and the daemon ends with
 * the last engine process that used it. Without the switch the shared `~/.omo/lsp-daemon` daemon is unchanged.
 */
export function scopeLspDaemonToAgentDir(env: NodeJS.ProcessEnv = process.env): void {
  const agentDir = explicitAgentDir(env)
  if (agentDir === undefined || !resolveAgentDirOnly({ env, agentDir })) return
  env["OMO_LSP_DAEMON_DIR"] ??= join(agentDir, "lsp")
  env["OMO_LSP_DAEMON_CALLER_SCOPED"] = "1"
}
