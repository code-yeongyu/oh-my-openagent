import { transcriptAttribution } from "@oh-my-opencode/memory-core"
import type { SenpiExtensionAPI } from "../../extension/types"
import { isOneShotSurface } from "./transient-identity"
import { sessionIdFrom, isRecord } from "./wiring-context"

// The current message enters the branch only after before_agent_start.
export function registerQuestionTurns(
  pi: SenpiExtensionAPI,
  env: Record<string, string | undefined>,
  allowRpc = false,
) {
  const pending = new Map<string, { inputId: string; text: string; sender?: { id: string } }>()
  pi.on("input", (event, ctx) => {
    const id = sessionIdFrom(ctx)
    if (!id) return
    pending.delete(id)
    if (
      !isRecord(event) ||
      event.attribution !== "user" ||
      (event.source !== "interactive" &&
        !(allowRpc && event.source === "rpc" && isRecord(ctx) && ctx.mode === "rpc")) ||
      event.chainCount !== undefined ||
      typeof event.inputId !== "string" ||
      typeof event.text !== "string" ||
      !event.text.trim()
    )
      return
    const { origin, sender } = transcriptAttribution("person", event.inputSender, event.text)
    if (origin === "person") pending.set(id, { inputId: event.inputId, text: event.text, sender })
  })
  pi.on("input_disposition", (event) => {
    if (isRecord(event)) for (const [id, input] of pending) if (input.inputId === event.inputId) pending.delete(id)
  })
  pi.on("session_shutdown", (_, ctx) => {
    pending.delete(sessionIdFrom(ctx) ?? "")
  })
  return (payload: unknown, ctx: unknown, id: string) => {
    const input = pending.get(id)
    pending.delete(id)
    if (
      !input ||
      !isRecord(payload) ||
      payload.trigger !== "prompt" ||
      payload.prompt !== input.text ||
      !isRecord(ctx) ||
      ctx.hasUI !== true ||
      isOneShotSurface({ pi, env })
    )
      return
    return { sender: input.sender }
  }
}
