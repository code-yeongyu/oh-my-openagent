import type { ComponentContext, SenpiExtensionAPI } from "../../extension/types"
import type { StructuredTurn } from "./structured-check"

/**
 * `thread_create` with `json_schema` (FAP `structured_output: "prompted"`): the schema rides on the `open_session`
 * context like the initial skills, the session keeps it in a durable entry (`omo-json-schema`) so a restart applies it
 * again, every turn's instructions end with the FAP request for one JSON value, and every ended turn records what was
 * read from its answer as an `omo-structured-output` entry right after it, which thread_read reports as the turn's
 * `structured_output` or `structured_error` (`tools/structured-turn.ts`).
 */
export const JSON_SCHEMA_CONTEXT_KEY = "json_schema"
export const JSON_SCHEMA_ENTRY = "omo-json-schema"
export const STRUCTURED_OUTPUT_ENTRY = "omo-structured-output"
export const STRUCTURED_OUTPUT_ASK =
  "Answer with one JSON value that satisfies this schema, in a fenced json block at the end of your reply:"

type JsonSchema = Readonly<Record<string, unknown>>

function schemaFrom(value: unknown): JsonSchema | undefined {
  let parsed = value
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as JsonSchema) : undefined
}

type SessionEntries = { readonly sessionManager?: { readonly getEntries?: () => unknown } }

async function persistedSchema(eventCtx: unknown): Promise<JsonSchema | undefined> {
  const entries = (await (eventCtx as SessionEntries | undefined)?.sessionManager?.getEntries?.()) ?? []
  if (!Array.isArray(entries)) return undefined
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index] as { readonly type?: unknown; readonly customType?: unknown; readonly data?: unknown }
    if (entry?.type === "custom" && entry.customType === JSON_SCHEMA_ENTRY)
      return schemaFrom((entry.data as { readonly schema?: unknown } | undefined)?.schema)
  }
  return undefined
}

type AnswerMessage = { readonly role?: unknown; readonly content?: unknown; readonly stopReason?: unknown }

/** The run's final answer text, or why there is none (a turn that ended on an error or an abort answered nothing). */
function finalAnswer(event: unknown): { readonly text: string } | { readonly missing: string } {
  const messages = (event as { readonly messages?: readonly AnswerMessage[] } | undefined)?.messages ?? []
  const last = [...messages].reverse().find((message) => message?.role === "assistant")
  if (last === undefined) return { missing: "the turn ended without an answer" }
  const stop = typeof last.stopReason === "string" ? last.stopReason : undefined
  if (stop === "error" || stop === "aborted") return { missing: `the turn ended without an answer (${stop})` }
  const parts = Array.isArray(last.content) ? last.content : [{ type: "text", text: last.content }]
  const text = parts
    .filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("")
  return text.trim() === "" ? { missing: "the turn's answer has no text" } : { text }
}

export function registerStructuredOutput(pi: SenpiExtensionAPI, ctx: ComponentContext): void {
  let schema: JsonSchema | undefined
  pi.on("session_start", async (_event, eventCtx) => {
    const persisted = await persistedSchema(eventCtx)
    const fromContext = schemaFrom(
      (pi.sessionContext as Readonly<Record<string, unknown>> | undefined)?.[JSON_SCHEMA_CONTEXT_KEY],
    )
    schema = persisted ?? fromContext
    if (persisted === undefined && fromContext !== undefined)
      pi.appendEntry?.(JSON_SCHEMA_ENTRY, { schema: fromContext })
  })
  pi.on(
    "before_agent_start",
    (payload: unknown) => {
      const systemPrompt = (payload as { readonly systemPrompt?: unknown } | undefined)?.systemPrompt
      if (schema === undefined || typeof systemPrompt !== "string") return undefined
      return { systemPrompt: `${systemPrompt}\n\n${STRUCTURED_OUTPUT_ASK}\n${JSON.stringify(schema, null, 2)}` }
    },
    { previewSafe: true },
  )
  pi.on("agent_end", async (event) => {
    if (schema === undefined) return
    const answer = finalAnswer(event)
    let turn: StructuredTurn
    if ("missing" in answer) turn = { structured_error: answer.missing }
    else
      try {
        turn = (await import("#omo-thread-client-runtime")).checkStructured(answer.text, schema)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        ctx.logger.warn(`thread: the structured output checker did not load: ${reason}`)
        turn = { structured_error: `the structured output checker did not load: ${reason}` }
      }
    pi.appendEntry?.(STRUCTURED_OUTPUT_ENTRY, turn)
  })
}
