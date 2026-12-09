import type { BackgroundManager } from "../../features/background-agent"
import type {
  CategoriesConfig,
  GitMasterConfig,
  BrowserAutomationProvider,
  AgentOverrides,
  SisyphusAgentConfig,
} from "../../config/schema"
import type { ModelFallbackControllerAccessor } from "../../hooks/model-fallback"
import type { OpencodeClient } from "./types"

export interface ExecutorContext {
  manager: BackgroundManager
  client: OpencodeClient
  directory: string
  userCategories?: CategoriesConfig
  gitMasterConfig?: GitMasterConfig
  sisyphusJuniorModel?: string
  browserProvider?: BrowserAutomationProvider
  agentOverrides?: AgentOverrides
  sisyphusAgentConfig?: SisyphusAgentConfig
  claudeCodeAgentsEnabled?: boolean
  modelFallbackControllerAccessor?: ModelFallbackControllerAccessor
  onSyncSessionCreated?: (event: { sessionID: string; parentID: string; title: string }) => Promise<void>
  syncPollTimeoutMs?: number
  taskCleanupDelayMs?: number
  /** omo.json `task.allowedProviders` in force for this call (omo#10378); unset means unrestricted. */
  allowedProviders?: readonly string[]
}

export interface ParentContext {
  sessionID: string
  messageID: string
  agent?: string
  model?: { providerID: string; modelID: string; variant?: string }
}

export interface SessionMessage {
  info?: {
    id?: string
    role?: string
    time?: { created?: number }
    finish?: string
    error?: unknown
    agent?: string
    model?: { providerID: string; modelID: string; variant?: string }
    modelID?: string
    providerID?: string
    variant?: string
  }
  parts?: Array<{ type?: string; text?: string }>
}
