import { join } from "node:path"
import { explicitAgentDir, resolveAgentDirOnly } from "@oh-my-opencode/omo-config-core"

/**
 * #15470: an engine run from its own agent directory under `contextFiles.agentDirOnly` gets an LSP daemon of its own,
 * with its state under that agent directory (unless the embedder already chose a directory). Without the switch the
 * shared `~/.omo/lsp-daemon` daemon is used. Either daemon ends with the last engine process holding its lease.
 */
export function scopeLspDaemonToAgentDir(env: NodeJS.ProcessEnv = process.env): void {
  const agentDir = explicitAgentDir(env)
  if (agentDir === undefined || !resolveAgentDirOnly({ env, agentDir })) return
  env["OMO_LSP_DAEMON_DIR"] ??= join(agentDir, "lsp")
}
