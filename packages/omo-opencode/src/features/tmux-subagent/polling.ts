import type { PluginInput } from "@opencode-ai/plugin"
import type { TmuxConfig } from "../../config/schema"
import { log } from "../../shared"
import type { TrackedSession } from "./types"
import { queryWindowState } from "./pane-state-querier"
import { executeAction } from "./action-executor"
import { parseSessionStatusResponse } from "./session-status-parser"
import { getMessageCount } from "./session-message-count"
import { waitForSessionReady as waitForSessionReadyFromClient } from "./session-ready-waiter"

export interface SessionPollingController {
  startPolling: () => void
  stopPolling: () => void
  closeSessionById: (sessionId: string) => Promise<void>
  waitForSessionReady: (sessionId: string) => Promise<boolean>
  pollSessions: () => Promise<void>
}
