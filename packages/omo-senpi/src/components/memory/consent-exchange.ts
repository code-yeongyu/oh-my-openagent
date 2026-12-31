import { redactSecretLikeMaterial, type ConsentExchange } from "@oh-my-opencode/memory-core"

import { sessionMessages, sessionUserInput } from "./journal-wiring"
import { textOf } from "./recall-session-read"

// The one exchange a memory write may cite as consent (lead ruling on #10498): the newest user message on the active
// branch, and only when the message right before it is the assistant's proposal. The assistant message that is making
// this very tool call is ignored; any other assistant message after the user's reply means the agent has moved on to a
// new proposal, so there is no consent for it and the user confirms explicitly.
export function pendingConsentExchange(entries: readonly unknown[], toolCallId: unknown): ConsentExchange[] {
  const messages = sessionMessages(entries)
  const last = messages.at(-1)
  const content = last?.body.content
  if (
    last?.role === "assistant" &&
    typeof toolCallId === "string" &&
    Array.isArray(content) &&
    content.some((block) => isRecord(block) && block.type === "toolCall" && block.id === toolCallId)
  )
    messages.pop()
  const reply = messages.at(-1)
  const proposal = messages.at(-2)
  if (reply?.role !== "user" || proposal?.role !== "assistant") return []
  const input = sessionUserInput(reply.entry, reply.body.content)
  if (input.origin !== "person" || input.sender !== undefined) return []
  const text = textOf(proposal.body.content)
  return text.trim() ? [{ proposal: redactSecretLikeMaterial(text), reply: input.text }] : []
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
