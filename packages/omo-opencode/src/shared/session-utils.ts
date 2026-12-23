import { findNearestMessageWithFields, findNearestMessageWithFieldsFromSDK } from "../features/hook-message-injector"
import {
  findNearestMessageWithFieldsFromMessages,
  type SDKMessage,
} from "../features/hook-message-injector/sdk-message-lookup"
import { isCompactionAgent } from "./compaction-marker"
import { normalizeSDKResponse } from "./normalize-sdk-response"
import { getMessageDir } from "./opencode-message-dir"
import { isSqliteBackend } from "./opencode-storage-detection"
import { log } from "./logger"
import { getAgentConfigKey } from "./agent-display-names"
import type { PluginInput } from "@opencode-ai/plugin"

const RECENT_MESSAGE_LIMIT = 5

async function getSessionAgent(client: PluginInput["client"], sessionID: string): Promise<string | undefined> {
  if (typeof client.session.get !== "function") return undefined

  try {
    const session = await client.session.get({ path: { id: sessionID } })
    const info = normalizeSDKResponse<{ readonly agent?: unknown } | undefined>(session, undefined, {
      preferResponseOnMissingData: true,
    })
    return typeof info?.agent === "string" ? info.agent.trim() : undefined
  } catch (error) {
    log("[session-utils] Session metadata unavailable", {
      sessionID,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

export async function isCallerOrchestrator(sessionID?: string, client?: PluginInput["client"]): Promise<boolean> {
  if (!sessionID) return false

  if (isSqliteBackend() && client) {
    try {
      const agent = await getSessionAgent(client, sessionID)
      if (agent && !isCompactionAgent(agent)) return getAgentConfigKey(agent) === "atlas"

      const recent = await client.session.messages({ path: { id: sessionID }, query: { limit: RECENT_MESSAGE_LIMIT } })
      const messages = normalizeSDKResponse<SDKMessage[]>(recent, [], { preferResponseOnMissingData: true })
      if (!Array.isArray(messages)) return false

      let nearest = findNearestMessageWithFieldsFromMessages(messages)
      if (!nearest?.agent && messages.length >= RECENT_MESSAGE_LIMIT) {
        nearest = await findNearestMessageWithFieldsFromSDK(client, sessionID)
      }
      return getAgentConfigKey(nearest?.agent ?? "") === "atlas"
    } catch (error) {
      log("[session-utils] SDK orchestrator check failed", {
        sessionID,
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }

  const messageDir = getMessageDir(sessionID)
  if (!messageDir) return false
  const nearest = findNearestMessageWithFields(messageDir)
  return getAgentConfigKey(nearest?.agent ?? "") === "atlas"
}
