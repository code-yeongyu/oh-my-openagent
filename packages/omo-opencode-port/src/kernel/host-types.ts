// Structural host types (Phase 0 pin: opencode v2.5.1 installed; @opencode-ai/plugin
// types are an optional peer — kernel defines the minimal surface it actually calls,
// so the package typechecks and tests without the peer installed).

export interface HostClient {
  session: {
    prompt(input: { path: { id: string }; body: Record<string, unknown> }): Promise<unknown>
    promptAsync(input: { path: { id: string }; body: Record<string, unknown> }): Promise<unknown>
    messages(input: { path: { id: string } }): Promise<unknown>
    abort(input: { path: { id: string } }): Promise<unknown>
    // Optional V1-shaped session methods. The V2 adapter's clientFromV2
    // forwards these to the host's flat session domain when present and
    // throws an explicit "not provided by host" error when absent.
    create?(input: { body: Record<string, unknown> }): Promise<unknown>
    list?(input?: Record<string, unknown>): Promise<unknown>
    get?(input: { path: { id: string } }): Promise<unknown>
    update?(input: { path: { id: string }; body: Record<string, unknown> }): Promise<unknown>
    remove?(input: { path: { id: string } }): Promise<unknown>
  }
  [key: string]: unknown
}

export interface V1PluginInput {
  client: HostClient
  directory: string
  worktree: string
  serverUrl?: URL
  $?: unknown
}

export type V1ToolDefinition = {
  description: string
  args: Record<string, unknown>
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown>
}

export interface ToolContext {
  sessionID: string
  messageID?: string
  agent?: string
  ask(input: unknown): Promise<unknown>
  abort(): void
}

export interface V1Hooks {
  config?(cfg: HostConfig): Promise<void>
  tool?: Record<string, V1ToolDefinition>
  "tool.definition"?(input: { toolID: string }, output: { description: string }): Promise<void>
  "chat.message"?(input: ChatMessageInput, output: ChatMessageOutput): Promise<void>
  "chat.params"?(input: unknown, output: { options: Record<string, unknown> }): Promise<void>
  "chat.headers"?(input: unknown, output: { headers: Record<string, string> }): Promise<void>
  "command.execute.before"?(input: { command: string }, output: { parts: unknown[] }): Promise<void>
  event?(input: { event: HostEvent }): Promise<void>
  "tool.execute.before"?(input: ToolHookInput, output: { args: Record<string, unknown> }): Promise<void>
  "tool.execute.after"?(input: ToolHookInput, output: { output: unknown }): Promise<void>
  "experimental.chat.messages.transform"?(input: { sessionID?: string }, output: { messages: HostMessage[] }): Promise<void>
  "experimental.chat.system.transform"?(input: unknown, output: { system: string[] }): Promise<void>
  "experimental.session.compacting"?(input: unknown, output: { context: string[] }): Promise<void>
  "experimental.compaction.autocontinue"?(input: unknown): Promise<void>
  dispose?(): Promise<void>
  [key: string]: unknown
}

export type V1Plugin = (input: V1PluginInput, options?: Record<string, unknown>) => Promise<V1Hooks>

export interface HostConfig {
  provider?: Record<string, unknown>
  agent?: Record<string, unknown>
  plugin?: unknown[]
  plugins?: unknown[]
  mcp?: Record<string, unknown>
  [key: string]: unknown
}

export interface ChatMessageInput {
  sessionID: string
  messageID?: string
  [key: string]: unknown
}

export interface ChatMessageOutput {
  message: { role?: string; parts?: Array<{ type?: string; text?: string }> }
  [key: string]: unknown
}

export interface ToolHookInput {
  tool: string
  sessionID?: string
  callID?: string
  [key: string]: unknown
}

export interface HostMessage {
  info?: Record<string, unknown>
  parts?: Array<{ type?: string; text?: string; [key: string]: unknown }>
  [key: string]: unknown
}

export interface HostEvent {
  type: string
  properties?: Record<string, unknown>
  sessionID?: string
  [key: string]: unknown
}

