import { redactSecretLikeMaterial, type ConsentExchange } from "@oh-my-opencode/memory-core"

import { sessionMessages, sessionUserInput } from "./journal-wiring"
import { textOf } from "./recall-session-read"

// Consent is evaluated just before the assistant turn that issued the memory call.
export function pendingConsentExchange(entries: readonly unknown[], toolCallId: unknown): ConsentExchange[] {
  const messages = sessionMessages(entries)
  const call = messages.findLastIndex(
    ({ role, body }) =>
      role === "assistant" &&
      typeof toolCallId === "string" &&
      Array.isArray(body.content) &&
      body.content.some((block) => isRecord(block) && block.type === "toolCall" && block.id === toolCallId),
  )
  const end = call < 0 ? messages.length : call
  const reply = messages[end - 1]
  const proposal = messages[end - 2]
  if (reply?.role !== "user" || proposal?.role !== "assistant") return []
  const input = sessionUserInput(reply.entry, reply.body.content)
  if (input.origin !== "person" || input.sender !== undefined) return []
  const text = textOf(proposal.body.content)
  return text.trim() ? [{ proposal: redactSecretLikeMaterial(text), reply: input.text }] : []
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
