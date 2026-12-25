// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// ACP stdio adapter (S6-A01..A03, W10): initialize capability
// negotiation, session lifecycle (new/load/resume/fork/list/close),
// the prompt loop over an injected chunk source, cancel, model/mode
// setters, and permission requests routed through the W1 approval
// evaluator (hermes-approvals.ts) with fail-closed presentation:
// when no presenter dep is configured a prompt-class tool call is
// auto-denied, never silently allowed. Text/tool-call conversion
// reuses the W2 hermes-acp-bridge functions
// (completionToStreamChunks, extractToolCallsFromText). Pure
// handlers over deps: the stdio transport itself is the lead's
// wiring (parse/format helpers below are the parity surface).
// No timers, no spawn, no network.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  completionToStreamChunks,
  extractToolCallsFromText,
  type AcpCompletionLike,
} from "./hermes-acp-bridge.ts"
import {
  evaluateHermesApproval,
  type HermesApprovalSessionState,
  type HermesApprovalsPolicy,
  type HermesSmartClassifier,
} from "./hermes-approvals.ts"

export interface HermesAcpPermissionOption {
  optionId: string
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always"
  name: string
}

export interface HermesAcpToolCallRef {
  id: string
  call_id: string
  name: string
  arguments: string
}

export interface HermesAcpPermissionRequest {
  sessionId: string
  toolCall: HermesAcpToolCallRef
  options: HermesAcpPermissionOption[]
}

export interface HermesAcpDeps {
  chunkSource?: (input: { sessionId: string; prompt: string; cwd?: string }) => AsyncIterable<unknown> | Iterable<unknown>
  approvalsPolicy?: HermesApprovalsPolicy
  approvalState?: HermesApprovalSessionState
  smartClassifier?: HermesSmartClassifier
  /** Presenter dep: returns the chosen optionId. Absent auto-denies prompt-class calls. */
  askPermission?: (req: HermesAcpPermissionRequest) => Promise<string> | string
  authMethodId?: string
  models?: { available: Array<{ modelId: string; name?: string; description?: string }>; currentModelId?: string }
  modes?: { available: Array<{ id: string; name: string; description?: string }>; currentModeId?: string }
  history?: Readonly<Record<string, readonly { role: string; text: string }[]>>
  idFactory?: () => string
  version?: string
}

export class HermesAcpRefusal extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function strParam(params: Record<string, unknown>, key: string): string | undefined {
  const value = params[key]
  return typeof value === "string" && value !== "" ? value : undefined
}

/** Permission options mirroring upstream acp_adapter/permissions.py naming. */
export function buildHermesAcpPermissionOptions(opts: { allowSession?: boolean; allowPermanent?: boolean } = {}): HermesAcpPermissionOption[] {
  const options: HermesAcpPermissionOption[] = [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }]
  if (opts.allowSession === true) options.push({ optionId: "allow_session", kind: "allow_always", name: "Allow for session" })
  if (opts.allowPermanent === true) options.push({ optionId: "allow_always", kind: "allow_always", name: "Allow always" })
  options.push({ optionId: "deny", kind: "reject_once", name: "Deny" })
  if (opts.allowPermanent === true) options.push({ optionId: "deny_always", kind: "reject_always", name: "Deny always" })
  return options
}

interface AcpSessionState {
  sessionId: string
  cwd: string
  modelId?: string
  modeId?: string
  cancelled: boolean
  grants: Set<string>
  turns: Array<{ role: string; text: string }>
}

export interface HermesAcpService {
  initialize(params: Record<string, unknown>): Record<string, unknown>
  authenticate(params: Record<string, unknown>): Record<string, unknown>
  newSession(params: Record<string, unknown>): Record<string, unknown>
  loadSession(params: Record<string, unknown>): Record<string, unknown>
  resumeSession(params: Record<string, unknown>): Record<string, unknown>
  forkSession(params: Record<string, unknown>): Record<string, unknown>
  listSessions(params: Record<string, unknown>): Record<string, unknown>
  closeSession(params: Record<string, unknown>): Record<string, unknown>
  cancel(params: Record<string, unknown>): Record<string, unknown>
  prompt(params: Record<string, unknown>): Promise<Record<string, unknown>>
  setSessionModel(params: Record<string, unknown>): Record<string, unknown>
  setSessionMode(params: Record<string, unknown>): Record<string, unknown>
  setSessionConfigOption(params: Record<string, unknown>): Record<string, unknown>
  handle(envelope: unknown): Promise<Record<string, unknown>>
}

export function createHermesAcp(deps: HermesAcpDeps = {}): HermesAcpService {
  const sessions = new Map<string, AcpSessionState>()
  let seq = 0
  const nextId = deps.idFactory ?? ((): string => `acp-session-${(seq += 1)}`)
  const authMethodId = deps.authMethodId ?? "hermes-provider"
  const grantsBySession = new Map<string, Set<string>>()

  function modelState(session?: AcpSessionState): Record<string, unknown> {
    const available = (deps.models?.available ?? []).map((m) => ({
      modelId: m.modelId,
      name: m.name ?? m.modelId,
      ...(m.description !== undefined ? { description: m.description } : {}),
    }))
    return {
      availableModels: available,
      currentModelId: session?.modelId ?? deps.models?.currentModelId ?? available[0]?.modelId ?? null,
    }
  }

  function modeState(session?: AcpSessionState): Record<string, unknown> {
    const available = (deps.modes?.available ?? []).map((m) => ({
      id: m.id,
      name: m.name,
      ...(m.description !== undefined ? { description: m.description } : {}),
    }))
    return {
      availableModes: available,
      currentModeId: session?.modeId ?? deps.modes?.currentModeId ?? available[0]?.id ?? null,
    }
  }

  function requireSession(params: Record<string, unknown>): AcpSessionState {
    const sessionId = strParam(params, "sessionId") ?? strParam(params, "session_id")
    if (sessionId === undefined) throw new HermesAcpRefusal("session_not_found", "acp: sessionId is required")
    const session = sessions.get(sessionId)
    if (session === undefined) throw new HermesAcpRefusal("session_not_found", `acp: session '${sessionId}' not found; refused`)
    return session
  }

  function createSession(cwd: string, parent?: AcpSessionState): AcpSessionState {
    const sessionId = nextId()
    const session: AcpSessionState = {
      sessionId,
      cwd,
      modelId: parent?.modelId,
      modeId: parent?.modeId,
      cancelled: false,
      grants: new Set(parent?.grants ?? []),
      turns: [...(parent?.turns ?? [])],
    }
    sessions.set(sessionId, session)
    grantsBySession.set(sessionId, session.grants)
    return session
  }

  async function decidePermission(session: AcpSessionState, toolCall: HermesAcpToolCallRef): Promise<string> {
    const options = buildHermesAcpPermissionOptions({ allowSession: true, allowPermanent: true })
    if (session.grants.has(toolCall.name)) return "allow_once"
    const verdict = await evaluateHermesApproval(
      { tool: toolCall.name, argsText: toolCall.arguments },
      deps.approvalsPolicy ?? {},
      { ...(deps.approvalState ?? {}), sessionGrants: [...(deps.approvalState?.sessionGrants ?? []), ...session.grants] },
      deps.smartClassifier !== undefined ? { smartClassifier: deps.smartClassifier } : {},
    )
    if (verdict.verdict === "allow") return "allow_once"
    if (verdict.verdict === "deny") return "deny"
    if (deps.askPermission === undefined) return "deny" // fail closed: no presenter, no allow
    const decision = await deps.askPermission({ sessionId: session.sessionId, toolCall, options })
    if (decision === "allow_session" || decision === "allow_always") session.grants.add(toolCall.name)
    return options.some((o) => o.optionId === decision) ? decision : "deny"
  }

  async function emitToolCall(session: AcpSessionState, toolCall: HermesAcpToolCallRef, updates: Array<Record<string, unknown>>): Promise<void> {
    updates.push({
      sessionUpdate: "tool_call",
      toolCallId: toolCall.id,
      title: toolCall.name,
      kind: "execute",
      status: "pending",
      rawInput: toolCall.arguments,
    })
    const decision = await decidePermission(session, toolCall)
    const allowed = decision.startsWith("allow")
    updates.push({
      sessionUpdate: "tool_call_update",
      toolCallId: toolCall.id,
      status: allowed ? "completed" : "failed",
      ...(allowed ? {} : { content: [{ type: "text", text: `permission ${decision}; tool call not executed by the ACP adapter` }] }),
    })
  }

  async function handleTextChunk(session: AcpSessionState, text: string, updates: Array<Record<string, unknown>>): Promise<void> {
    if (text === "") return
    const { toolCalls, cleanedText } = extractToolCallsFromText(text)
    if (cleanedText !== "") {
      updates.push({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: cleanedText },
      })
    }
    for (const call of toolCalls) {
      await emitToolCall(session, { id: call.id, call_id: call.call_id, name: call.function.name, arguments: call.function.arguments }, updates)
    }
  }

  const service: HermesAcpService = {
    initialize(params) {
      void params
      return {
        protocolVersion: 1,
        agentInfo: { name: "hermes-agent", version: deps.version ?? "0.1.0" },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
          sessionCapabilities: { close: {}, fork: {}, list: {}, resume: {} },
        },
        authMethods: [{ id: authMethodId, name: "Configured provider credentials" }],
      }
    },
    authenticate(params) {
      const methodId = (strParam(params, "methodId") ?? "").trim().toLowerCase()
      if (methodId !== authMethodId.toLowerCase()) {
        throw new HermesAcpRefusal(
          "auth_refused",
          `acp authenticate refused: method '${methodId || "(none)"}' is not the advertised auth method '${authMethodId}'`,
        )
      }
      return {}
    },
    newSession(params) {
      const cwd = strParam(params, "cwd") ?? ""
      const session = createSession(cwd)
      return { sessionId: session.sessionId, models: modelState(session), modes: modeState(session) }
    },
    loadSession(params) {
      const session = requireSession(params)
      const cwd = strParam(params, "cwd")
      if (cwd !== undefined) session.cwd = cwd
      const replay = [...session.turns, ...((deps.history?.[session.sessionId]) ?? [])].map((turn) => ({
        sessionUpdate: turn.role === "assistant" ? "agent_message_chunk" : "user_message_chunk",
        content: { type: "text", text: turn.text },
      }))
      return { models: modelState(session), modes: modeState(session), replay }
    },
    resumeSession(params) {
      const sessionId = strParam(params, "sessionId") ?? strParam(params, "session_id")
      const existing = sessionId !== undefined ? sessions.get(sessionId) : undefined
      const session = existing ?? createSession(strParam(params, "cwd") ?? "")
      return { models: modelState(session), modes: modeState(session) }
    },
    forkSession(params) {
      const parent = requireSession(params)
      const session = createSession(strParam(params, "cwd") ?? parent.cwd, parent)
      return { sessionId: session.sessionId, models: modelState(session), modes: modeState(session) }
    },
    listSessions(params) {
      const cursor = strParam(params, "cursor")
      const cwd = strParam(params, "cwd")
      let all = [...sessions.values()]
      if (cwd !== undefined) all = all.filter((s) => s.cwd === cwd)
      if (cursor !== undefined) {
        const idx = all.findIndex((s) => s.sessionId === cursor)
        all = idx >= 0 ? all.slice(idx + 1) : []
      }
      return {
        sessions: all.map((s) => ({ sessionId: s.sessionId, cwd: s.cwd })),
        nextCursor: null,
      }
    },
    closeSession(params) {
      const session = requireSession(params)
      sessions.delete(session.sessionId)
      grantsBySession.delete(session.sessionId)
      return {}
    },
    cancel(params) {
      const sessionId = strParam(params, "sessionId") ?? strParam(params, "session_id")
      const session = sessionId !== undefined ? sessions.get(sessionId) : undefined
      if (session !== undefined) session.cancelled = true
      return {}
    },
    async prompt(params) {
      const session = requireSession(params)
      if (deps.chunkSource === undefined) {
        throw new HermesAcpRefusal(
          "chunk_source_not_configured",
          "acp prompt refused: no 'chunkSource' dep configured; the adapter never fabricates a model turn (exact-name refusal)",
        )
      }
      const promptChunks = Array.isArray(params["prompt"]) ? (params["prompt"] as unknown[]) : []
      const promptText = promptChunks
        .map((chunk) => (isRecord(chunk) && typeof chunk["text"] === "string" ? (chunk["text"] as string) : ""))
        .join("")
      session.cancelled = false
      const updates: Array<Record<string, unknown>> = []
      let stopReason = "end_turn"
      const iterable = deps.chunkSource({ sessionId: session.sessionId, prompt: promptText, cwd: session.cwd })
      for await (const chunk of iterable) {
        if (session.cancelled) {
          stopReason = "cancelled"
          break
        }
        if (typeof chunk === "string") {
          await handleTextChunk(session, chunk, updates)
          continue
        }
        if (!isRecord(chunk)) continue
        if (Array.isArray(chunk["choices"])) {
          const stream = completionToStreamChunks(chunk as unknown as AcpCompletionLike)
          for (const piece of stream) {
            const choices = Array.isArray(piece["choices"]) ? (piece["choices"] as unknown[]) : []
            for (const choice of choices) {
              if (!isRecord(choice)) continue
              const message = isRecord(choice["delta"]) ? (choice["delta"] as Record<string, unknown>) : choice
              const content = message["content"]
              if (typeof content === "string") await handleTextChunk(session, content, updates)
              const rawToolCalls = message["tool_calls"]
              if (Array.isArray(rawToolCalls)) {
                for (const [i, raw] of rawToolCalls.entries()) {
                  if (!isRecord(raw)) continue
                  const fn = isRecord(raw["function"]) ? (raw["function"] as Record<string, unknown>) : {}
                  const name = typeof fn["name"] === "string" ? (fn["name"] as string) : ""
                  if (name === "") continue
                  const argsRaw = fn["arguments"]
                  await emitToolCall(
                    session,
                    {
                      id: typeof raw["id"] === "string" ? (raw["id"] as string) : `acp_call_${updates.length}_${i}`,
                      call_id: typeof raw["id"] === "string" ? (raw["id"] as string) : `acp_call_${updates.length}_${i}`,
                      name,
                      arguments: typeof argsRaw === "string" ? argsRaw : JSON.stringify(argsRaw ?? {}),
                    },
                    updates,
                  )
                }
              }
              if (choice["finish_reason"] === "length") stopReason = "max_tokens"
            }
          }
          continue
        }
        const text = typeof chunk["text"] === "string" ? (chunk["text"] as string) : typeof chunk["content"] === "string" ? (chunk["content"] as string) : ""
        if (text !== "") await handleTextChunk(session, text, updates)
      }
      session.turns.push({ role: "user", text: promptText })
      const assistantText = updates
        .filter((u) => u["sessionUpdate"] === "agent_message_chunk")
        .map((u) => (isRecord(u["content"]) && typeof u["content"]["text"] === "string" ? (u["content"]["text"] as string) : ""))
        .join("")
      if (assistantText !== "") session.turns.push({ role: "assistant", text: assistantText })
      return { stopReason, updates }
    },
    setSessionModel(params) {
      const session = requireSession(params)
      const modelId = strParam(params, "modelId")
      if (modelId === undefined) throw new HermesAcpRefusal("model_not_configured", "acp set_model refused: modelId is required")
      session.modelId = modelId
      return {}
    },
    setSessionMode(params) {
      const session = requireSession(params)
      const modeId = strParam(params, "modeId")
      if (modeId === undefined) throw new HermesAcpRefusal("mode_not_configured", "acp set_mode refused: modeId is required")
      session.modeId = modeId
      return {}
    },
    setSessionConfigOption(params) {
      const session = requireSession(params)
      void session
      return { configOptions: [] }
    },
    async handle(envelope) {
      const record = isRecord(envelope) ? envelope : {}
      const id = typeof record["id"] === "string" || typeof record["id"] === "number" ? record["id"] : null
      const method = typeof record["method"] === "string" ? (record["method"] as string) : ""
      const params = isRecord(record["params"]) ? (record["params"] as Record<string, unknown>) : {}
      try {
        switch (method) {
          case "initialize":
            return { id, result: service.initialize(params) }
          case "authenticate":
            return { id, result: service.authenticate(params) }
          case "session/new":
            return { id, result: service.newSession(params) }
          case "session/load":
            return { id, result: service.loadSession(params) }
          case "session/resume":
            return { id, result: service.resumeSession(params) }
          case "session/fork":
            return { id, result: service.forkSession(params) }
          case "session/list":
            return { id, result: service.listSessions(params) }
          case "session/close":
            return { id, result: service.closeSession(params) }
          case "session/cancel":
            return { id, result: service.cancel(params) }
          case "session/prompt":
            return { id, result: await service.prompt(params) }
          case "session/set_model":
            return { id, result: service.setSessionModel(params) }
          case "session/set_mode":
            return { id, result: service.setSessionMode(params) }
          case "session/set_config_option":
            return { id, result: service.setSessionConfigOption(params) }
          default:
            return { id, error: { code: -32601, message: `unknown method: ${method}` } }
        }
      } catch (err) {
        if (err instanceof HermesAcpRefusal) {
          return { id, error: { code: err.code, message: err.message } }
        }
        return { id, error: { code: "internal_error", message: err instanceof Error ? err.message : String(err) } }
      }
    },
  }
  return service
}

/** Parses one stdio JSON-RPC line; blank lines yield null. */
export function parseHermesAcpStdioLine(line: string): unknown | null {
  const trimmed = line.trim()
  if (trimmed === "") return null
  return JSON.parse(trimmed) as unknown
}

export function formatHermesAcpMessage(message: unknown): string {
  return JSON.stringify(message)
}

export function createHermesAcpFeature(deps: HermesAcpDeps = {}): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-acp",
    apiVersion: 1,
    provides: ["hermes-acp"],
    configSchema: {
      parse: (input: unknown) => (input !== null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {}),
    },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      ctx.services.set("hermes-acp", createHermesAcp(deps))
      ctx.log("hermes-acp ready", {})
      return {}
    },
  })
}
