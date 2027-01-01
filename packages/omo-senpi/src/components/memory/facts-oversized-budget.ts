import {
  selectCappedFactsBatch,
  type CappedFactsBatchInput,
  loadFactsPersona,
  serializeFactsPayload,
  type FactsPayload,
} from "@oh-my-opencode/memory-core"

import { agreementPrompt } from "./facts-agreement-prompts"
import { factsAgreementContract } from "./facts-agreement-tool"
import { FACTS_RECORD_TOOL_NAME, factsRecordContract } from "./facts-record-tool"

// A bounded exception for one indivisible entry; ordinary batching stays at 128 KiB.
export const FACTS_OVERSIZED_BYTES = 512 * 1024
export const FACTS_OUTPUT_TOKENS = 4096
export const FACTS_REQUEST_LIMIT = 8
export const FACTS_RECORD_BYTES = 128 * 1024
export const FACTS_RECORD_LIMIT = 256
const CONTEXT_FRAMING_RESERVE = 8192
// Senpi adds built-in instructions and environment context after loading the persona.
const CHILD_INSTRUCTION_RESERVE = 4096
// Runtime message timestamps and provider framing added after admission.
const NORMALIZATION_BYTES = 128

export type FactsModelCapacity = { readonly contextWindow: number; readonly maxTokens: number }

export function factsPrompt(payloadText: string): string {
  return `Extract durable facts with ${FACTS_RECORD_TOOL_NAME}.\n\n${payloadText}`
}

export function factsContextFits(context: unknown, model: FactsModelCapacity): boolean {
  return (
    Number.isSafeInteger(model.contextWindow) &&
    model.contextWindow > 0 &&
    Number.isSafeInteger(model.maxTokens) &&
    model.maxTokens > 0 &&
    // UTF-8 bytes conservatively overestimate text tokens, including escaped JSON and tool schemas.
    Buffer.byteLength(JSON.stringify(context), "utf8") +
      Math.min(FACTS_OUTPUT_TOKENS, model.maxTokens) +
      CONTEXT_FRAMING_RESERVE <=
      model.contextWindow
  )
}

export function selectFactsRequest(input: CappedFactsBatchInput, model: unknown) {
  return selectCappedFactsBatch({ ...input, requestFits: (payload) => childRequestFits(payload, model) !== false })
}

export function admitOversizedFacts(payload: FactsPayload, model: unknown): boolean {
  return payload.entries.length === 1 && childRequestFits(payload, model) === true
}

export function childRequestFits(payload: FactsPayload, model: unknown) {
  if (
    model === null ||
    typeof model !== "object" ||
    !("contextWindow" in model) ||
    typeof model.contextWindow !== "number" ||
    !("maxTokens" in model) ||
    typeof model.maxTokens !== "number"
  )
    return undefined
  const capacity = { contextWindow: model.contextWindow, maxTokens: model.maxTokens }
  const text = serializeFactsPayload({ ...payload, agreementEventVersion: 2 })
  return (
    Buffer.byteLength(text, "utf8") <= FACTS_OVERSIZED_BYTES &&
    requestFits(loadFactsPersona(), factsPrompt(text), [factsRecordContract], capacity) &&
    (payload.agreements === undefined || requestFits(agreementPrompt, text, [factsAgreementContract], capacity))
  )
}

export function requestFits(systemPrompt: string, text: string, tools: readonly unknown[], model: FactsModelCapacity) {
  return factsContextFits(
    { systemPrompt, messages: [{ role: "user", content: [{ type: "text", text }] }], tools },
    {
      contextWindow: model.contextWindow - CHILD_INSTRUCTION_RESERVE - NORMALIZATION_BYTES,
      maxTokens: model.maxTokens,
    },
  )
}
