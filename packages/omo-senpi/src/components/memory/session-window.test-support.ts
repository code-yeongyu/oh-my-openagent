// Session fixtures for the bounded session-window tests: real senpi SessionManagers over real session files.
import type { SessionManager } from "../../senpi-test-runtime"

const USAGE = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

export type AppendableMessage = Parameters<SessionManager["appendMessage"]>[0]

export function userMessage(text: string): AppendableMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: 1 }
}

export function assistantMessage(
  text: string,
  toolCall?: { readonly id: string; readonly name: string; readonly arguments: Record<string, string> },
): AppendableMessage {
  return {
    role: "assistant",
    content: [
      { type: "text", text },
      ...(toolCall === undefined
        ? []
        : [{ type: "toolCall" as const, id: toolCall.id, name: toolCall.name, arguments: toolCall.arguments }]),
    ],
    api: "anthropic-messages",
    provider: "fixture",
    model: "fixture",
    usage: USAGE,
    stopReason: "stop",
    timestamp: 1,
  }
}

export function ownedAssistantMessage(content: { type: "text"; text: string }[]): AppendableMessage {
  return {
    role: "assistant",
    content,
    api: "anthropic-messages",
    provider: "fixture",
    model: "fixture",
    usage: USAGE,
    stopReason: "stop",
    timestamp: 1,
  }
}

export function toolResultMessage(toolCallId: string, text: string): AppendableMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "read",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 1,
  }
}

/** Deterministic PRNG so the generated sequence is the same on every run. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let value = Math.imul(state ^ (state >>> 15), 1 | state)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
}
