// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` agent/acp_openai_bridge.py (ACP has no
// OpenAI tools/tool_calls channel, so tool schemas travel into the prompt
// as text and calls are parsed back out of the response text). No Hermes
// code copied; the wire objects here are plain records shaped like the
// OpenAI SDK objects Hermes consumes downstream.

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

export const TOOL_CALL_BLOCK_RE = /<tool_call>\s*(\{.*?\})\s*<\/tool_call>/s
export const TOOL_CALL_JSON_RE = /\{\s*"id"\s*:\s*"[^"]+"\s*,\s*"type"\s*:\s*"function"\s*,\s*"function"\s*:\s*\{.*?\}\s*\}/s

export const TOOL_CALL_CONTRACT =
  "Available tools (OpenAI function schema). " +
  "When using a tool, emit ONLY <tool_call>{...}</tool_call> with one JSON object " +
  "containing id/type/function{name,arguments}. arguments must be a JSON string."

export interface AcpToolSpec {
  name: string
  description: unknown
  parameters: unknown
}

export interface AcpToolCall {
  id: string
  call_id: string
  response_item_id: null
  type: "function"
  function: { name: string; arguments: string }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function namedFunction(container: unknown): { fn: Record<string, unknown>; name: string } | null {
  if (!isRecord(container)) return null
  const fn = container["function"]
  if (!isRecord(fn)) return null
  const name = fn["name"]
  if (typeof name !== "string" || name.trim() === "") return null
  return { fn, name: name.trim() }
}

/** Flatten OpenAI tools into {name, description, parameters} specs; malformed entries are skipped. */
export function toolSpecsFromOpenAiTools(
  tools: readonly unknown[] | null | undefined,
  opts: { allowlist?: Iterable<string> | null } = {},
): AcpToolSpec[] {
  const allowed =
    opts.allowlist !== undefined && opts.allowlist !== null
      ? new Set([...opts.allowlist].map((n) => String(n).trim()))
      : null
  const specs: AcpToolSpec[] = []
  for (const tool of tools ?? []) {
    const named = namedFunction(tool)
    if (named === null) continue
    if (allowed !== null && !allowed.has(named.name)) continue
    specs.push({
      name: named.name,
      description: "description" in named.fn ? named.fn["description"] : "",
      parameters: "parameters" in named.fn ? named.fn["parameters"] : {},
    })
  }
  return specs
}

/** Prompt sections carrying the forwarded tool schemas plus the choice hint (empty when neither applies). */
export function renderToolBridgeSections(
  tools: readonly unknown[] | null | undefined,
  toolChoice?: unknown,
  opts: { allowlist?: Iterable<string> | null } = {},
): string[] {
  const specs = toolSpecsFromOpenAiTools(tools, opts)
  const sections: string[] = []
  if (specs.length > 0) sections.push(`${TOOL_CALL_CONTRACT}\n${JSON.stringify(specs)}`)
  if (toolChoice !== undefined) sections.push(`Tool choice hint: ${JSON.stringify(toolChoice)}`)
  return sections
}

export function buildOpenAiToolCall(input: { callId: string; name: string; arguments: string }): AcpToolCall {
  return {
    id: input.callId,
    call_id: input.callId,
    response_item_id: null,
    type: "function",
    function: { name: input.name, arguments: input.arguments },
  }
}

function parseToolCall(rawJson: string, ordinal: number): AcpToolCall | null {
  let obj: unknown
  try {
    obj = JSON.parse(rawJson)
  } catch {
    return null
  }
  const named = namedFunction(obj)
  if (named === null) return null
  const fnArgsRaw = "arguments" in named.fn ? named.fn["arguments"] : "{}"
  const fnArgs = typeof fnArgsRaw === "string" ? fnArgsRaw : JSON.stringify(fnArgsRaw)
  const rawId = isRecord(obj) ? obj["id"] : undefined
  const callId = typeof rawId === "string" && rawId.trim() !== "" ? rawId : `acp_call_${ordinal}`
  return buildOpenAiToolCall({ callId, name: named.name, arguments: fnArgs })
}

/**
 * Pull tool_call blocks out of ACP response text. The XML block pattern
 * runs first; the bare-JSON fallback runs only when no XML block parsed.
 * A malformed block is still consumed (removed from the cleaned text),
 * matching the Hermes span accounting exactly.
 */
export function extractToolCallsFromText(text: unknown): { toolCalls: AcpToolCall[]; cleanedText: string } {
  if (typeof text !== "string" || text.trim() === "") return { toolCalls: [], cleanedText: "" }
  const extracted: AcpToolCall[] = []
  const consumedSpans: Array<[number, number]> = []
  const patterns: Array<{ re: RegExp; group: number }> = [
    { re: TOOL_CALL_BLOCK_RE, group: 1 },
    { re: TOOL_CALL_JSON_RE, group: 0 },
  ]
  for (const { re, group } of patterns) {
    const globalRe = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`)
    for (const match of text.matchAll(globalRe)) {
      const raw = match[group]
      if (raw !== undefined) {
        const call = parseToolCall(raw, extracted.length + 1)
        if (call !== null) extracted.push(call)
      }
      consumedSpans.push([match.index, match.index + match[0].length])
    }
    if (extracted.length > 0) break
  }
  if (consumedSpans.length === 0) return { toolCalls: extracted, cleanedText: text.trim() }

  consumedSpans.sort((a, b) => a[0] - b[0])
  const merged: Array<[number, number]> = []
  for (const [start, end] of consumedSpans) {
    const last = merged[merged.length - 1]
    if (last === undefined || start > last[1]) merged.push([start, end])
    else last[1] = Math.max(last[1], end)
  }
  const parts: string[] = []
  let cursor = 0
  for (const [start, end] of merged) {
    if (cursor < start) parts.push(text.slice(cursor, start))
    cursor = Math.max(cursor, end)
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  const cleanedText = parts
    .map((p) => p.trim())
    .filter((p) => p !== "")
    .join("\n")
    .trim()
  return { toolCalls: extracted, cleanedText }
}

export interface AcpCompletionLike {
  choices: Array<{ message: Record<string, unknown>; finish_reason?: unknown }>
  usage?: unknown
  model?: unknown
  [key: string]: unknown
}

/** Array subclass carrying response-level attributes, mirroring the Hermes StreamChunks list. */
export class StreamChunks extends Array<Record<string, unknown>> {
  [key: string]: unknown
}

/**
 * Re-shape a one-shot ACP response as OpenAI stream chunks (data chunk
 * plus usage chunk). Every completion attribute other than
 * choices/usage/model is copied onto the returned array.
 */
export function completionToStreamChunks(completion: AcpCompletionLike): StreamChunks {
  const choice = completion.choices[0] as AcpCompletionLike["choices"][number]
  const message = choice.message
  const rawToolCalls = message["tool_calls"]
  let toolCallDeltas: unknown = null
  if (Array.isArray(rawToolCalls) && rawToolCalls.length > 0) {
    toolCallDeltas = rawToolCalls.map((toolCall, index) => {
      const tc = isRecord(toolCall) ? toolCall : {}
      const fn = isRecord(tc["function"]) ? tc["function"] : {}
      return {
        index,
        id: "id" in tc ? tc["id"] : null,
        type: "type" in tc && tc["type"] !== undefined ? tc["type"] : "function",
        function: {
          name: "name" in fn ? fn["name"] : null,
          arguments: "arguments" in fn ? fn["arguments"] : null,
        },
      }
    })
  }
  const content = message["content"]
  const delta: Record<string, unknown> = {
    role: "assistant",
    content: content ? content : null,
    tool_calls: toolCallDeltas,
    reasoning_content: "reasoning_content" in message ? message["reasoning_content"] : null,
    reasoning: "reasoning" in message ? message["reasoning"] : null,
  }
  const dataChunk: Record<string, unknown> = {
    choices: [{ index: 0, delta, finish_reason: choice.finish_reason }],
    model: completion.model,
    usage: null,
  }
  const usageChunk: Record<string, unknown> = { choices: [], model: completion.model, usage: completion.usage }
  const chunks = new StreamChunks(dataChunk, usageChunk)
  for (const [key, value] of Object.entries(completion)) {
    if (key !== "choices" && key !== "usage" && key !== "model") chunks[key] = value
  }
  return chunks
}

export function parseHermesAcpBridgeConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

/**
 * hermes-acp-bridge microlith (services-only, zero tools this wave).
 * Provides `hermes-acp-bridge`: the pure ACP/OpenAI bridge functions
 * for later waves to route through.
 */
export function createHermesAcpBridgeFeature(): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-acp-bridge",
    apiVersion: 1,
    provides: ["hermes-acp-bridge"],
    configSchema: { parse: parseHermesAcpBridgeConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = {
        toolCallBlockRe: TOOL_CALL_BLOCK_RE,
        toolCallJsonRe: TOOL_CALL_JSON_RE,
        toolCallContract: TOOL_CALL_CONTRACT,
        toolSpecsFromOpenAiTools,
        renderToolBridgeSections,
        extractToolCallsFromText,
        completionToStreamChunks,
        buildOpenAiToolCall,
      }
      ctx.services.set("hermes-acp-bridge", service)
      ctx.log("hermes-acp-bridge ready", {})
      return {}
    },
  })
}
