import { findNearestMessageWithFields } from "../features/hook-message-injector"
import { findNearestMessageWithFieldsFromMessages } from "../features/hook-message-injector/sdk-message-lookup"
import { isCompactionAgent } from "./compaction-marker"
import { getMessageDir } from "./opencode-message-dir"
import { isSqliteBackend } from "./opencode-storage-detection"
import { log } from "./logger"
import { getAgentConfigKey } from "./agent-display-names"
import type { PluginInput } from "@opencode-ai/plugin"

export async function isCallerOrchestrator(sessionID?: string, client?: PluginInput["client"]): Promise<boolean> {
  if (!sessionID) return false

  if (isSqliteBackend() && client) {
    try {
      const path = { id: sessionID }
      const session = await client.session.get({ path }).catch((error: unknown) => {
        log("[session-utils] Session metadata unavailable", { sessionID, error: String(error) })
        return null
      })
      const info = session?.data
      const agent = info && "agent" in info && typeof info.agent === "string" ? info.agent.trim() : ""
      if (agent && !isCompactionAgent(agent)) return getAgentConfigKey(agent) === "atlas"

      const recent = await client.session.messages({ path, query: { limit: 5 } })
      const nearest = findNearestMessageWithFieldsFromMessages(recent.data ?? [])
      return getAgentConfigKey(nearest?.agent ?? "") === "atlas"
    } catch (error) {
      log("[session-utils] SDK orchestrator check failed", { sessionID, error: String(error) })
      return false
    }
  }

  const messageDir = getMessageDir(sessionID)
  if (!messageDir) return false
  const nearest = findNearestMessageWithFields(messageDir)
  return getAgentConfigKey(nearest?.agent ?? "") === "atlas"
}
