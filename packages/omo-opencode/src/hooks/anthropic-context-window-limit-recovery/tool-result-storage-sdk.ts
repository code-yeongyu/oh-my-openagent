import type { PluginInput } from "@opencode-ai/plugin"
import { TRUNCATION_MESSAGE } from "./storage-paths"
import type { ToolResultInfo } from "./tool-part-types"
import { patchPart } from "../../shared/opencode-http-api"
import { log } from "../../shared/logger"
import { normalizeSDKResponse } from "../../shared"

type OpencodeClient = PluginInput["client"]

interface SDKToolPart {
  id: string
  type: string
  callID?: string
  tool?: string
  state?: {
    status?: string
    input?: Record<string, unknown>
    output?: string
    error?: string
    time?: { start?: number; end?: number; compacted?: number }
  }
}

export async function truncateToolResultAsync(
  client: OpencodeClient,
  sessionID: string,
  messageID: string,
  partId: string,
  part: SDKToolPart,
): Promise<{ success: boolean; toolName?: string; originalSize?: number }> {
  if (!part.state?.output) return { success: false }

  const originalSize = part.state.output.length
  const toolName = part.tool

  const updatedPart: Record<string, unknown> = {
    ...part,
    state: {
      ...part.state,
      output: TRUNCATION_MESSAGE,
      time: {
        ...(part.state.time ?? { start: Date.now() }),
        compacted: Date.now(),
      },
    },
  }

  try {
    const patched = await patchPart(client, sessionID, messageID, partId, updatedPart)
    if (!patched) return { success: false }
    return { success: true, toolName, originalSize }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error)
    log("[context-window-recovery] truncateToolResultAsync failed", { error: errorMessage })
    return { success: false }
  }
}
