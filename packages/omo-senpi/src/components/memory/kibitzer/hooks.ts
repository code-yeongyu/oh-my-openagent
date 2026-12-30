// The resident Kibitzer's hook registrations. Every capture is AWAITED inside its handler: the host
// disposes the event ctx as soon as a handler returns, so the sink must read what it needs (the
// bounded session window, registry, payload) before that - the sink never keeps the ctx. `tool_result`
// captures the result head first and only then lets delivery steer a held nudge; `agent_settled` is
// bookkeeping (the turn is over for delivery, the sink captures its branch reader) and never wakes
// anything. A reload or tree move forgets the watcher's remembered branch.
// `tool_call` / `tool_result` / `turn_end` also tell delivery which tool calls are executing: a
// verdict accepted while none is steers nothing and waits for the next tool boundary or prompt.

import { describe } from "./describe-error"
import type { ComponentLogger, SenpiExtensionAPI } from "../../../extension/types"
import type { MemoryIdentityContext } from "../context"
import { loadSessionWindowRuntime } from "../session-window-runtime-loader"
import type { KibitzerDelivery } from "./delivery"

/** Where the hooks hand each event, while the ctx is still alive. */
export interface KibitzerHookSink {
  onPrompt(payload: unknown, eventCtx: unknown): Promise<void>
  onToolCall(payload: unknown, eventCtx: unknown): Promise<void>
  onToolResult(payload: unknown, eventCtx: unknown): Promise<void>
  onSettled(eventCtx: unknown): Promise<void>
}

export interface KibitzerHooksOptions {
  readonly sink: KibitzerHookSink
  readonly delivery: Pick<
    KibitzerDelivery,
    "onToolResult" | "markRunning" | "markSettled" | "markToolStarted" | "markToolFinished" | "markTurnEnded"
  >
  readonly env: Readonly<Record<string, string | undefined>>
  readonly resolveContext: (sessionId: string) => MemoryIdentityContext | undefined
  readonly resolveSessionId: (eventCtx: unknown) => string | undefined
  readonly logger?: ComponentLogger
}

// A memory worker child (reflection / facts) reasons ABOUT memory; it must never grow a Kibitzer of its own.
const CHILD_SENTINELS = ["SENPI_MEMORY_REFLECTION", "SENPI_MEMORY_FACTS"] as const

export function registerKibitzerHooks(pi: SenpiExtensionAPI, options: KibitzerHooksOptions): void {
  const isMemoryChild = (): boolean => CHILD_SENTINELS.some((sentinel) => options.env[sentinel] === "1")

  const forget = async (eventCtx: unknown): Promise<void> => {
    try {
      ;(await loadSessionWindowRuntime()).forgetSessionWindow(eventCtx)
    } catch (error: unknown) {
      options.logger?.warn("omo-senpi kibitzer session forget failed", { error: describe(error) })
    }
  }
  pi.on("session_start", (_payload, eventCtx) => forget(eventCtx))
  pi.on("session_tree", (_payload, eventCtx) => forget(eventCtx))

  pi.on(
    "before_agent_start",
    async (payload, eventCtx) => {
      if (isRecord(payload) && payload.preview === true) return undefined
      try {
        if (!isRecord(payload) || payload.type !== "before_agent_start" || typeof payload.prompt !== "string")
          return undefined
        if (isMemoryChild()) return undefined
        const sessionId = options.resolveSessionId(eventCtx)
        if (sessionId !== undefined) options.delivery.markRunning(sessionId)
        await options.sink.onPrompt(payload, eventCtx)
      } catch (error: unknown) {
        options.logger?.warn("omo-senpi kibitzer prompt capture failed", { error: describe(error) })
      }
      return undefined
    },
    { previewSafe: true },
  )

  pi.on("tool_call", async (payload, eventCtx) => {
    try {
      if (isMemoryChild()) return undefined
      await options.sink.onToolCall(payload, eventCtx)
    } catch (error: unknown) {
      options.logger?.warn("omo-senpi kibitzer tool_call capture failed", { error: describe(error) })
    }
    try {
      const sessionId = options.resolveSessionId(eventCtx)
      const toolCallId = toolCallIdOf(payload)
      if (sessionId !== undefined && toolCallId !== undefined) options.delivery.markToolStarted(sessionId, toolCallId)
    } catch (error: unknown) {
      options.logger?.warn("omo-senpi kibitzer tool_call tracking failed", { error: describe(error) })
    }
    return undefined
  })

  pi.on("tool_result", async (payload, eventCtx) => {
    try {
      if (!isMemoryChild()) await options.sink.onToolResult(payload, eventCtx)
    } catch (error: unknown) {
      options.logger?.warn("omo-senpi kibitzer tool_result capture failed", { error: describe(error) })
    }
    try {
      const sessionId = options.resolveSessionId(eventCtx)
      const toolCallId = toolCallIdOf(payload)
      if (sessionId !== undefined && toolCallId !== undefined) options.delivery.markToolFinished(sessionId, toolCallId)
      const context = sessionId === undefined ? undefined : options.resolveContext(sessionId)
      if (sessionId !== undefined && context !== undefined) {
        // Not awaited (#13074): delivery reads the ctx synchronously before its first await, and a steer or
        // ledger write that never settles must not hold the PostToolUse hook, and with it the whole turn.
        void options.delivery.onToolResult(sessionId, context, eventCtx).catch((error: unknown) => {
          options.logger?.warn("omo-senpi kibitzer tool_result delivery failed", { error: describe(error) })
        })
      }
    } catch (error: unknown) {
      options.logger?.warn("omo-senpi kibitzer tool_result delivery failed", { error: describe(error) })
    }
    return undefined
  })

  pi.on("turn_end", (_payload, eventCtx) => {
    try {
      const sessionId = options.resolveSessionId(eventCtx)
      if (sessionId !== undefined) options.delivery.markTurnEnded(sessionId)
    } catch (error: unknown) {
      options.logger?.warn("omo-senpi kibitzer turn_end hook failed", { error: describe(error) })
    }
    return undefined
  })

  pi.on(
    "agent_settled",
    async (_payload, eventCtx) => {
      try {
        const sessionId = options.resolveSessionId(eventCtx)
        if (sessionId !== undefined) options.delivery.markSettled(sessionId)
        if (!isMemoryChild()) await options.sink.onSettled(eventCtx)
      } catch (error: unknown) {
        options.logger?.warn("omo-senpi kibitzer settle hook failed", { error: describe(error) })
      }
      return undefined
    },
    { hookLabel: "kibitzer.markSettled" },
  )
}

function toolCallIdOf(payload: unknown): string | undefined {
  return isRecord(payload) && typeof payload.toolCallId === "string" && payload.toolCallId !== ""
    ? payload.toolCallId
    : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
