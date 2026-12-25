// Kibitzer feeder (port MVP): the capture -> candidates -> wake -> judge ->
// accept pipeline that feeds the manual queue in kibitzer.ts. It mirrors the
// Senpi sidecar semantics (see
// .omo/evidence/20261213-residuals/kibitzer-feeder-audit.txt) with the MVP
// substitutions the audit recommends:
// - Judge: one structured generate-text call, not a resident child session
//   with five tools. It can only answer {path, hint} JSON or silence.
// - Collection: memory-core planRecallQueries + selectRecallCandidates are
//   reused verbatim; only the corpus source changes (MemoryEnginePort), and
//   transcript-mention exclusion is a plain path-substring check.
// - Wake policy: decideWake order (max_items_zero, no_candidates,
//   no_new_candidate, cooldown), the 2 accepted wakes per 10 minutes per
//   session cooldown, and the system/ exclusion mirror wake-policy.ts.
// - Snapshots: newest 20 events verbatim plus a folded digest (1024 chars),
//   bodies redacted before truncation at prompt 4000 / assistant 1500 /
//   tool args 400 / result 600. Redaction is memory-core redactUrl only;
//   the Senpi sensitive-output mirror is not ported in this MVP.
// - Durability: in memory only. No pending file, surfaced ledger file,
//   wake lease, backoff, or reseed. The queue already lives in this
//   process and drains in this process, so held nudges share its lifetime.
// - A judge failure keeps its candidates marked offered (no automatic
//   retry); only a new candidate re-arms a wake. Senpi carries failed
//   payloads into a backed-off retry instead.
// Dormancy is honest, never simulated: the feeder is inactive when the
// kibitzer gate is off, when no generate-text function resolves, or when
// no memory corpus resolves (memory recall unavailable). Status names
// which gate is missing.

import {
  containsSecretLikeMaterial,
  describeInvalidHint,
  planRecallQueries,
  redactUrl,
  selectRecallCandidates,
  type RecallCandidate,
} from "@oh-my-opencode/memory-core"
import type { MemoryRecallDocument } from "./memory.ts"

/** Character caps per snapshot event body (mirrors the Senpi event caps). */
export const KIBITZER_FEEDER_EVENT_CAPS = {
  prompt: 4000,
  assistant: 1500,
  toolArgs: 400,
  resultHead: 600,
} as const

export const KIBITZER_FEEDER_BUFFER_SIZE = 20
export const KIBITZER_FEEDER_DIGEST_MAX_CHARS = 1024
/** Newest USER texts feeding the planner (mirrors RECALL_TEXT_WINDOW). */
export const KIBITZER_FEEDER_USER_TEXT_WINDOW = 6
/** Tool-argument texts kept for planner tool slots (mirrors ToolArgWindow). */
export const KIBITZER_FEEDER_TOOL_TEXT_WINDOW = 8
/** Accepted-nudge cooldown: at most this many delivered wakes per window. */
export const KIBITZER_FEEDER_COOLDOWN_LIMIT = 2
export const KIBITZER_FEEDER_COOLDOWN_WINDOW_MS = 600_000
/** senpi memory.recall.max_items default (1..5 in the schema). */
export const KIBITZER_FEEDER_DEFAULT_MAX_ITEMS = 2
export const KIBITZER_FEEDER_HINT_MAX_CHARS = 200

const DIGEST_TAIL_FRAGMENTS = 12
const DIGEST_FRAGMENT_CHARS = 72
const CANDIDATE_FIELD_CAP_CHARS = 200
const JUDGE_ERROR_CAP_CHARS = 200

/** Hidden channels whose text must never re-enter the planner or the judge. */
export const KIBITZER_FEEDER_EXCLUDED_CUSTOM_TYPES: ReadonlySet<string> = new Set([
  "omo-kibitzer:recall",
  "omo-memorian:recall",
  "omo-memory:notice",
])

export type FeederEventKind = "prompt" | "assistant" | "tool_call" | "tool_result"

export interface FeederEvent {
  /** Position of the source message in the raw sequence (0 based). */
  cursor: number
  kind: FeederEventKind
  /** Redacted, then truncated to the kind cap. */
  body: string
  truncated: boolean
  tool?: string
  callId?: string
  isError?: boolean
  /** True for memory-owned hidden channels; kept out of planner and judge. */
  excluded?: boolean
}

export interface FeederDigest {
  count: number
  firstCursor: number
  lastCursor: number
  line: string
}

export interface FeederTranscriptTurn {
  role: "user" | "assistant"
  text: string
}

export interface FeederSnapshot {
  sessionID: string
  /** Newest events, oldest first, at most KIBITZER_FEEDER_BUFFER_SIZE. */
  events: readonly FeederEvent[]
  digest?: FeederDigest
  /** Newest first, at most KIBITZER_FEEDER_USER_TEXT_WINDOW, hidden excluded. */
  userTexts: readonly string[]
  /** Newest first tool-argument texts for planner tool slots. */
  toolTexts: readonly string[]
  /** Both roles, oldest first, newest window only, hidden excluded. */
  transcript: readonly FeederTranscriptTurn[]
}

export type FeederWakeSilenceReason = "max_items_zero" | "no_candidates" | "no_new_candidate" | "cooldown"

export type FeederWakeDecision<T extends { readonly path: string }> =
  | { readonly wake: true; readonly candidates: readonly T[] }
  | { readonly wake: false; readonly reason: FeederWakeSilenceReason }

export interface FeederWakeDecisionInput<T extends { readonly path: string }> {
  readonly candidates: readonly T[]
  readonly offered: ReadonlySet<string>
  readonly surfaced: ReadonlySet<string>
  readonly maxItems: number
  readonly cooldownExhausted: boolean
}

export function isFeederSystemPath(path: string): boolean {
  return path === "system/" || path.startsWith("system/")
}

/** Wake gate, freshness before cooldown, mirroring the Senpi decideWake. */
export function decideFeederWake<T extends { readonly path: string }>(
  input: FeederWakeDecisionInput<T>,
): FeederWakeDecision<T> {
  if (input.maxItems <= 0) return { wake: false, reason: "max_items_zero" }
  if (input.candidates.length === 0) return { wake: false, reason: "no_candidates" }
  const fresh: T[] = []
  const seen = new Set<string>()
  for (const candidate of input.candidates) {
    if (seen.has(candidate.path)) continue
    if (input.offered.has(candidate.path)) continue
    if (input.surfaced.has(candidate.path)) continue
    if (isFeederSystemPath(candidate.path)) continue
    seen.add(candidate.path)
    fresh.push(candidate)
  }
  if (fresh.length === 0) return { wake: false, reason: "no_new_candidate" }
  if (input.cooldownExhausted) return { wake: false, reason: "cooldown" }
  return { wake: true, candidates: fresh }
}

export interface FeederCooldown {
  exhausted(): boolean
  charge(): void
  charges(): number
}

export function createFeederCooldown(
  session: { charges: number[] },
  options: { now?: () => number; limit?: number; windowMs?: number } = {},
): FeederCooldown {
  const now = options.now ?? Date.now
  const limit = options.limit ?? KIBITZER_FEEDER_COOLDOWN_LIMIT
  const windowMs = options.windowMs ?? KIBITZER_FEEDER_COOLDOWN_WINDOW_MS
  const live = (): number[] => {
    const start = now() - windowMs
    session.charges = session.charges.filter((timestamp) => timestamp > start)
    return session.charges
  }
  return {
    exhausted: () => live().length >= limit,
    charge: () => {
      live().push(now())
    },
    charges: () => live().length,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Redact (memory-core masks) first, then truncate to the exact cap with a marker. */
export function boundFeederText(text: string, cap: number): { body: string; truncated: boolean } {
  const clean = redactUrl(text)
  if (clean.length <= cap) return { body: clean, truncated: false }
  const marker = ` [+${clean.length - cap} chars]`
  if (cap <= marker.length) return { body: withoutDanglingSurrogate(clean.slice(0, cap)), truncated: true }
  return { body: `${withoutDanglingSurrogate(clean.slice(0, cap - marker.length))}${marker}`, truncated: true }
}

function withoutDanglingSurrogate(text: string): string {
  const last = text.charCodeAt(text.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, -1) : text
}

function escapeFeederXml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
}

function capForKind(kind: FeederEventKind): number {
  switch (kind) {
    case "prompt":
      return KIBITZER_FEEDER_EVENT_CAPS.prompt
    case "assistant":
      return KIBITZER_FEEDER_EVENT_CAPS.assistant
    case "tool_call":
      return KIBITZER_FEEDER_EVENT_CAPS.toolArgs
    case "tool_result":
      return KIBITZER_FEEDER_EVENT_CAPS.resultHead
  }
}

/** Tool-argument text for planner slots: a summary field wins, else compact JSON. */
export function toolArgsTextOf(tool: string, args: unknown): string {
  void tool
  if (typeof args === "string") return args
  if (isRecord(args)) {
    const summary = args["summary"]
    if (typeof summary === "string" && summary.length > 0) return summary
    const code = args["code"]
    if (typeof code === "string" && code.length > 0) return code
  }
  try {
    return JSON.stringify(args) ?? ""
  } catch {
    return ""
  }
}

function stringField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === "string" && value.length > 0) return value
  }
  return undefined
}

function isExcludedMessage(customType: string | undefined, text: string): boolean {
  if (customType !== undefined && KIBITZER_FEEDER_EXCLUDED_CUSTOM_TYPES.has(customType)) return true
  return text.trimStart().startsWith("<recalled-memory")
}

interface NormalizedMessage {
  role?: string
  customType?: string
  parts: unknown[]
}

function normalizeMessage(raw: unknown): NormalizedMessage | undefined {
  if (!isRecord(raw)) return undefined
  let message: Record<string, unknown> = raw
  // Senpi branch entry shape is tolerated so snapshots stay portable.
  if (isRecord(raw["message"])) {
    if (raw["type"] !== "message") return undefined
    message = raw["message"]
  }
  const info = isRecord(message["info"]) ? message["info"] : undefined
  const role = stringField(message, "role") ?? (info ? stringField(info, "role") : undefined)
  const customType = stringField(message, "customType", "custom_type") ?? (info ? stringField(info, "customType") : undefined)
  const partsValue = message["parts"] ?? message["content"]
  if (Array.isArray(partsValue)) return { role, customType, parts: partsValue }
  if (typeof partsValue === "string") return { role, customType, parts: [{ type: "text", text: partsValue }] }
  const text = stringField(message, "text")
  if (text !== undefined) return { role, customType, parts: [{ type: "text", text }] }
  return { role, customType, parts: [] }
}

function toolPartFields(part: Record<string, unknown>): { tool?: string; argsText: string; resultText?: string; callId?: string; isError?: boolean } | undefined {
  const type = stringField(part, "type")
  const state = isRecord(part["state"]) ? part["state"] : undefined
  const tool = stringField(part, "tool", "toolName", "name")
  const isToolPart =
    type === "tool" || type === "tool-call" || type === "tool_call" || (tool !== undefined && (state !== undefined || "args" in part || "input" in part))
  if (!isToolPart) return undefined
  const argsRaw = part["args"] ?? part["input"] ?? part["arguments"] ?? state?.["input"]
  const resultRaw = state?.["output"] ?? part["output"] ?? part["result"]
  const status = state ? stringField(state, "status") : undefined
  return {
    tool,
    argsText: argsRaw === undefined ? "" : toolArgsTextOf(tool ?? "", argsRaw),
    ...(typeof resultRaw === "string" ? { resultText: resultRaw } : resultRaw !== undefined ? { resultText: toolArgsTextOf(tool ?? "", resultRaw) } : {}),
    callId: stringField(part, "callID", "callId", "toolCallId", "id"),
    isError: status === "error" || part["isError"] === true,
  }
}

function pushEvent(events: FeederEvent[], event: Omit<FeederEvent, "cursor"> & { cursor: number }): void {
  events.push(event)
}

function normalizeMessagesToEvents(rawMessages: readonly unknown[]): FeederEvent[] {
  const events: FeederEvent[] = []
  rawMessages.forEach((raw, cursor) => {
    const message = normalizeMessage(raw)
    if (message === undefined) return
    let pendingText = ""
    let pendingKind: "prompt" | "assistant" | undefined
    const flushText = (): void => {
      if (pendingKind === undefined || pendingText.trim().length === 0) {
        pendingText = ""
        pendingKind = undefined
        return
      }
      const bounded = boundFeederText(pendingText, capForKind(pendingKind))
      pushEvent(events, {
        cursor,
        kind: pendingKind,
        body: bounded.body,
        truncated: bounded.truncated,
        ...(isExcludedMessage(message.customType, pendingText) ? { excluded: true } : {}),
      })
      pendingText = ""
      pendingKind = undefined
    }
    for (const part of message.parts) {
      if (typeof part === "string") {
        if (message.role === "user" || message.role === "assistant") {
          pendingKind ??= message.role === "user" ? "prompt" : "assistant"
          pendingText += part
        }
        continue
      }
      if (!isRecord(part)) continue
      const toolPart = toolPartFields(part)
      if (toolPart !== undefined) {
        flushText()
        const callId = toolPart.callId !== undefined && toolPart.callId.length > 64 ? toolPart.callId.slice(0, 64) : toolPart.callId
        if (toolPart.argsText.trim().length > 0) {
          const bounded = boundFeederText(toolPart.argsText, KIBITZER_FEEDER_EVENT_CAPS.toolArgs)
          pushEvent(events, {
            cursor,
            kind: "tool_call",
            body: bounded.body,
            truncated: bounded.truncated,
            ...(toolPart.tool !== undefined ? { tool: toolPart.tool } : {}),
            ...(callId !== undefined ? { callId } : {}),
          })
        }
        if (toolPart.resultText !== undefined && toolPart.resultText.trim().length > 0) {
          const bounded = boundFeederText(toolPart.resultText, KIBITZER_FEEDER_EVENT_CAPS.resultHead)
          pushEvent(events, {
            cursor,
            kind: "tool_result",
            body: bounded.body,
            truncated: bounded.truncated,
            ...(toolPart.tool !== undefined ? { tool: toolPart.tool } : {}),
            ...(callId !== undefined ? { callId } : {}),
            isError: toolPart.isError === true,
          })
        }
        continue
      }
      const text = part["text"]
      if (typeof text === "string" && (message.role === "user" || message.role === "assistant")) {
        if (pendingKind === undefined) pendingKind = message.role === "user" ? "prompt" : "assistant"
        pendingText += pendingText.length > 0 && part["type"] === "text" ? `\n${text}` : text
      }
    }
    flushText()
  })
  return events
}

function fragmentOf(event: FeederEvent): string {
  const label = event.tool === undefined ? event.kind : `${event.kind}(${event.tool})`
  const status = event.isError === true ? " error" : ""
  const body = event.body.replace(/\s+/g, " ").trim()
  const clipped = body.length > DIGEST_FRAGMENT_CHARS ? `${body.slice(0, DIGEST_FRAGMENT_CHARS)}...` : body
  return `${label}${status} "${clipped}"`
}

function buildDigestLine(folded: readonly FeederEvent[]): string {
  const first = folded[0]
  const last = folded[folded.length - 1]
  if (first === undefined || last === undefined) return ""
  const header = `${folded.length} earlier events folded (cursor ${first.cursor}..${last.cursor}): `
  const budget = Math.max(0, KIBITZER_FEEDER_DIGEST_MAX_CHARS - header.length)
  const head = fragmentOf(first)
  let tail = folded.slice(1).slice(-DIGEST_TAIL_FRAGMENTS).map(fragmentOf)
  const join = (fragments: readonly string[]): string => fragments.join(" | ")
  let body = join([head, ...tail])
  while (body.length > budget && tail.length > 0) {
    tail = tail.slice(1)
    body = join([head, ...tail])
  }
  const line = redactUrl(`${header}${body}`).replace(/[\r\n]+/g, " ")
  return line.length <= KIBITZER_FEEDER_DIGEST_MAX_CHARS ? line : line.slice(0, KIBITZER_FEEDER_DIGEST_MAX_CHARS)
}

function finalizeSnapshot(sessionID: string, allEvents: readonly FeederEvent[]): FeederSnapshot {
  const userTexts: string[] = []
  for (let index = allEvents.length - 1; index >= 0 && userTexts.length < KIBITZER_FEEDER_USER_TEXT_WINDOW; index -= 1) {
    const event = allEvents[index]
    if (event !== undefined && event.kind === "prompt" && event.excluded !== true && event.body.trim().length > 0) {
      userTexts.push(event.body)
    }
  }
  const toolTexts: string[] = []
  for (let index = allEvents.length - 1; index >= 0 && toolTexts.length < KIBITZER_FEEDER_TOOL_TEXT_WINDOW; index -= 1) {
    const event = allEvents[index]
    if (event !== undefined && event.kind === "tool_call" && event.body.trim().length > 0) toolTexts.push(event.body)
  }
  const transcript: FeederTranscriptTurn[] = []
  for (let index = allEvents.length - 1; index >= 0 && transcript.length < KIBITZER_FEEDER_USER_TEXT_WINDOW; index -= 1) {
    const event = allEvents[index]
    if (event === undefined || event.excluded === true) continue
    if (event.kind === "prompt") transcript.push({ role: "user", text: event.body })
    else if (event.kind === "assistant") transcript.push({ role: "assistant", text: event.body })
  }
  transcript.reverse()
  const folded = allEvents.slice(0, Math.max(0, allEvents.length - KIBITZER_FEEDER_BUFFER_SIZE))
  const events = allEvents.slice(folded.length)
  const digest: FeederDigest | undefined =
    folded.length === 0
      ? undefined
      : {
          count: folded.length,
          firstCursor: folded[0]?.cursor ?? 0,
          lastCursor: folded[folded.length - 1]?.cursor ?? 0,
          line: buildDigestLine(folded),
        }
  return {
    sessionID,
    events,
    ...(digest === undefined ? {} : { digest }),
    userTexts,
    toolTexts,
    transcript,
  }
}

/** Client message-list result shapes: array, {data:[...]}, or {messages:[...]}. */
export function extractFeederMessages(raw: unknown): unknown[] | undefined {
  if (Array.isArray(raw)) return raw
  if (isRecord(raw)) {
    const data = raw["data"]
    if (Array.isArray(data)) return data
    const messages = raw["messages"]
    if (Array.isArray(messages)) return messages
  }
  return undefined
}

export function buildFeederSnapshot(sessionID: string, rawMessages: readonly unknown[]): FeederSnapshot {
  return finalizeSnapshot(sessionID, normalizeMessagesToEvents(rawMessages))
}

export function collectFeederCandidates(
  snapshot: FeederSnapshot,
  corpus: readonly MemoryRecallDocument[],
  options: { surfaced: ReadonlySet<string>; maxItems: number },
): RecallCandidate[] {
  if (options.maxItems <= 0 || corpus.length === 0) return []
  if (snapshot.userTexts.length === 0 && snapshot.toolTexts.length === 0) return []
  const queries =
    snapshot.toolTexts.length === 0
      ? planRecallQueries(snapshot.userTexts)
      : planRecallQueries(snapshot.userTexts, { toolTexts: snapshot.toolTexts })
  if (queries.length === 0) return []
  const documents: ReadonlyMemoryDocument[] = corpus.map((doc) => ({ path: doc.path, description: doc.description, body: doc.body }))
  const selected = selectRecallCandidates(documents, queries, { maxItems: options.maxItems, surfaced: options.surfaced })
  // Simplified transcript-mention exclusion: a candidate whose exact path
  // already appears in the visible conversation is not offered again.
  const visibleText = [...snapshot.events.map((e) => e.body), ...(snapshot.digest ? [snapshot.digest.line] : [])].join("\n")
  return selected.filter((candidate) => !visibleText.includes(candidate.path))
}

type ReadonlyMemoryDocument = { readonly path: string; readonly description: string; readonly body: string }

export interface FeederJudgeNudge {
  path: string
  hint: string
}

export type FeederCandidateRejection =
  | "path_not_candidate"
  | "already_surfaced"
  | "system_path"
  | "secret_like_material"
  | "empty"
  | "too-long"
  | "multiline"
  | "decision-commentary"
  | "addresses-agent"
  | "max_items"

/**
 * One judge answer against the admission contract, in the Senpi nudge-tool
 * order: candidate membership, surfaced, system path, secret material,
 * then the hint shape rules from memory-core describeInvalidHint.
 */
export function validateFeederNudge(
  nudge: FeederJudgeNudge,
  context: { candidates: ReadonlySet<string>; surfaced: ReadonlySet<string>; acceptedCount: number; maxItems: number },
): FeederCandidateRejection | undefined {
  if (!context.candidates.has(nudge.path)) return "path_not_candidate"
  if (context.surfaced.has(nudge.path)) return "already_surfaced"
  if (isFeederSystemPath(nudge.path)) return "system_path"
  if (containsSecretLikeMaterial(nudge.hint)) return "secret_like_material"
  const invalid = describeInvalidHint(nudge.hint)
  if (invalid !== undefined) return invalid
  if (context.acceptedCount >= context.maxItems) return "max_items"
  return undefined
}

export type JudgeParseResult =
  | { kind: "silence" }
  | { kind: "nudges"; nudges: readonly FeederJudgeNudge[] }
  | { kind: "error"; reason: "invalid_json" | "invalid_shape" }

/** Parse judge JSON only. Fences are stripped, outer prose is not salvaged beyond the outermost braces. */
export function parseFeederJudgeOutput(raw: string): JudgeParseResult {
  let text = raw.trim()
  if (text.startsWith("```")) {
    const lines = text.split("\n")
    lines.shift()
    if (lines.length > 0 && lines[lines.length - 1]?.trim().startsWith("```")) lines.pop()
    text = lines.join("\n").trim()
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    const start = text.indexOf("{")
    const end = text.lastIndexOf("}")
    const arrStart = text.indexOf("[")
    const arrEnd = text.lastIndexOf("]")
    const objectSpan = start >= 0 && end > start ? text.slice(start, end + 1) : undefined
    const arraySpan = arrStart >= 0 && arrEnd > arrStart ? text.slice(arrStart, arrEnd + 1) : undefined
    const span = objectSpan ?? arraySpan
    if (span === undefined) return { kind: "error", reason: "invalid_json" }
    try {
      value = JSON.parse(span)
    } catch {
      return { kind: "error", reason: "invalid_json" }
    }
  }
  const entries = judgeEntriesOf(value)
  if (entries === undefined) return { kind: "error", reason: "invalid_shape" }
  if (entries === null) return { kind: "silence" }
  if (entries.length === 0) return { kind: "silence" }
  return { kind: "nudges", nudges: entries }
}

function judgeEntriesOf(value: unknown): readonly FeederJudgeNudge[] | null | undefined {
  if (value === null) return null
  if (Array.isArray(value)) return judgeEntryList(value)
  if (!isRecord(value)) return undefined
  if (value["path"] === null) return null
  const nudges = value["nudges"]
  if (Array.isArray(nudges)) return judgeEntryList(nudges)
  const single = judgeEntry(value)
  return single === undefined ? undefined : [single]
}

function judgeEntryList(values: readonly unknown[]): readonly FeederJudgeNudge[] | undefined {
  const out: FeederJudgeNudge[] = []
  for (const value of values) {
    const entry = judgeEntry(value)
    if (entry === undefined) return undefined
    out.push(entry)
  }
  return out
}

function judgeEntry(value: unknown): FeederJudgeNudge | undefined {
  if (!isRecord(value)) return undefined
  const path = value["path"]
  const hint = value["hint"]
  if (typeof path !== "string" || path.length === 0 || typeof hint !== "string") return undefined
  return { path, hint }
}

const FEEDER_PERSONA = [
  "You are a memory lookout watching one conversation and a short list of stored notes.",
  "A note is worth surfacing only when it would change the next step: it contradicts the current plan,",
  "records a failed attempt at the same approach, or holds a constraint the work is about to miss.",
  "Most conversations need no nudge, and silence is the usual correct answer.",
  "Answer with JSON only, no other text:",
  '{"path":"<candidate path>","hint":"<one factual sentence, at most 200 characters, stating what the note records>"}',
  'Use {"path":null,"hint":null} when no note qualifies.',
  "Write the hint as a plain observation about the note. Do not address the reader and do not phrase it as an instruction.",
].join("\n")

export function buildFeederJudgePrompt(snapshot: FeederSnapshot, candidates: readonly RecallCandidate[]): string {
  const lines: string[] = [FEEDER_PERSONA, "", "Conversation:"]
  if (snapshot.digest !== undefined) lines.push(`[earlier] ${escapeFeederXml(snapshot.digest.line)}`)
  for (const event of snapshot.events) {
    if (event.excluded === true) continue
    const label = event.tool !== undefined ? `${event.kind}(${event.tool})` : event.kind
    lines.push(`[${label}] ${escapeFeederXml(event.body)}`)
  }
  if (snapshot.events.length === 0 && snapshot.digest === undefined) {
    for (const turn of snapshot.transcript) lines.push(`[${turn.role}] ${escapeFeederXml(turn.text)}`)
  }
  lines.push("", "Candidate notes:")
  for (const candidate of candidates) {
    const description = redactUrl(candidate.description).replace(/\s+/g, " ").slice(0, CANDIDATE_FIELD_CAP_CHARS)
    const excerpt = redactUrl(candidate.excerpt).replace(/\s+/g, " ").slice(0, CANDIDATE_FIELD_CAP_CHARS)
    lines.push(`- [[${redactUrl(candidate.path)}]] ${escapeFeederXml(description)} :: ${escapeFeederXml(excerpt)}`)
  }
  return lines.join("\n")
}

/** Parent-rendered delivery block: fixed own-words framing around the validated hint. */
export function renderFeederNudgeBlock(nudge: FeederJudgeNudge): string {
  const path = escapeFeederXml(redactUrl(nudge.path))
  const hint = escapeFeederXml(redactUrl(nudge.hint))
  return [
    `<recalled-memory source="[[${path}]]">`,
    "A background memory check matched this stored note to the current work. It may not apply; treat it as reference, keep the current task, and confirm with the person before relying on it.",
    hint,
    "</recalled-memory>",
  ].join("\n")
}

export interface KibitzerFeederStatus {
  active: boolean
  dormantReason?: "kibitzer-disabled" | "generate-text-unavailable" | "memory-unavailable"
  wakesOffered: number
  wakesAccepted: number
  lastJudgeError?: string
}

export interface FeederOfferOutcome {
  action: "woke" | "silence" | "buffered" | "dormant"
  reason: string
  judgeCalled: boolean
  enqueued: number
}

export interface KibitzerFeederDeps {
  enqueue(nudge: { sessionID: string; text: string }): void
  queueCount(sessionID?: string): number
  isEnabled(): boolean
  /** Judge override; wins over the services generate-text function. */
  generateText?: (prompt: string) => Promise<unknown>
  /** Resolves the services generate-text function when no override is set. */
  resolveGenerateText?: () => unknown
  /**
   * Corpus for one agent. Returning undefined means recall is unavailable
   * (no memory engine resolves) and the feeder goes dormant.
   */
  resolveCorpus(agentID: string): Promise<readonly MemoryRecallDocument[] | undefined>
  /** Snapshot source; absent or failing falls back to hook payload text. */
  fetchMessages?(sessionID: string): Promise<unknown>
  now?: () => number
  maxItems?: number
  /** Queue depth at which accepted nudges stop enqueueing (marked surfaced regardless). */
  queueCapPerSession?: number
  log?: (msg: string, meta?: Record<string, unknown>) => void
}

export interface KibitzerFeeder {
  captureAndOffer(input: {
    sessionID: string
    agentID?: string
    hookText?: string
    hookToolText?: string
    hookTool?: string
  }): Promise<FeederOfferOutcome>
  captureOnly(input: { sessionID: string; resultText?: string; tool?: string; isError?: boolean }): Promise<void>
  offerSnapshot(sessionID: string, snapshot: FeederSnapshot, agentID?: string): Promise<FeederOfferOutcome>
  status(): KibitzerFeederStatus
  whenIdle(): Promise<void>
  resetSession(sessionID: string): void
}

interface FeederSessionState {
  offered: Set<string>
  surfaced: Set<string>
  charges: number[]
  rawEvents: FeederEvent[]
  agentID: string
  chain: Promise<unknown>
}

function boundJudgeError(reason: string, detail?: string): string {
  const text = detail === undefined ? reason : `${reason}: ${detail}`
  const redacted = redactUrl(text).replace(/\s+/g, " ").trim()
  return redacted.length > JUDGE_ERROR_CAP_CHARS ? redacted.slice(0, JUDGE_ERROR_CAP_CHARS) : redacted
}

function generateTextOf(result: unknown): string | undefined {
  if (typeof result === "string") return result
  if (isRecord(result)) {
    const data = result["data"]
    if (isRecord(data) && typeof data["text"] === "string") return data["text"]
    if (typeof result["text"] === "string") return result["text"]
  }
  return undefined
}

export function createKibitzerFeeder(deps: KibitzerFeederDeps): KibitzerFeeder {
  const now = deps.now ?? Date.now
  const maxItems = deps.maxItems ?? KIBITZER_FEEDER_DEFAULT_MAX_ITEMS
  const sessions = new Map<string, FeederSessionState>()
  let wakesOffered = 0
  let wakesAccepted = 0
  let lastJudgeError: string | undefined
  let memoryDormant = false

  const stateFor = (sessionID: string, agentID?: string): FeederSessionState => {
    let state = sessions.get(sessionID)
    if (state === undefined) {
      state = { offered: new Set(), surfaced: new Set(), charges: [], rawEvents: [], agentID: agentID ?? "default", chain: Promise.resolve() }
      sessions.set(sessionID, state)
    }
    if (agentID !== undefined && agentID.length > 0) state.agentID = agentID
    return state
  }

  const resolveGenerate = (): ((prompt: string) => Promise<unknown>) | undefined => {
    if (typeof deps.generateText === "function") return deps.generateText
    const candidate = deps.resolveGenerateText?.()
    return typeof candidate === "function" ? (candidate as (prompt: string) => Promise<unknown>) : undefined
  }

  const dormantReasonNow = (): KibitzerFeederStatus["dormantReason"] => {
    if (!deps.isEnabled()) return "kibitzer-disabled"
    if (resolveGenerate() === undefined) return "generate-text-unavailable"
    if (memoryDormant) return "memory-unavailable"
    return undefined
  }

  const offerNow = async (sessionID: string, snapshot: FeederSnapshot, agentID?: string): Promise<FeederOfferOutcome> => {
    const state = stateFor(sessionID, agentID)
    if (!deps.isEnabled()) return { action: "dormant", reason: "kibitzer-disabled", judgeCalled: false, enqueued: 0 }
    const generate = resolveGenerate()
    if (generate === undefined) {
      return { action: "dormant", reason: "generate-text-unavailable", judgeCalled: false, enqueued: 0 }
    }
    if (maxItems <= 0) return { action: "silence", reason: "max_items_zero", judgeCalled: false, enqueued: 0 }
    let corpus: readonly MemoryRecallDocument[] | undefined
    try {
      corpus = await deps.resolveCorpus(state.agentID)
    } catch (error) {
      memoryDormant = true
      lastJudgeError = boundJudgeError("memory-unavailable", error instanceof Error ? error.message : String(error))
      deps.log?.("kibitzer feeder corpus load failed", { sessionID, error: lastJudgeError })
      return { action: "dormant", reason: "memory-unavailable", judgeCalled: false, enqueued: 0 }
    }
    if (corpus === undefined) {
      memoryDormant = true
      return { action: "dormant", reason: "memory-unavailable", judgeCalled: false, enqueued: 0 }
    }
    memoryDormant = false
    const candidates = collectFeederCandidates(snapshot, corpus, { surfaced: state.surfaced, maxItems })
    if (candidates.length === 0) return { action: "silence", reason: "no_candidates", judgeCalled: false, enqueued: 0 }
    const cooldown = createFeederCooldown(state, { now })
    const decision = decideFeederWake({
      candidates,
      offered: state.offered,
      surfaced: state.surfaced,
      maxItems,
      cooldownExhausted: cooldown.exhausted(),
    })
    if (!decision.wake) return { action: "silence", reason: decision.reason, judgeCalled: false, enqueued: 0 }

    const fresh = decision.candidates
    for (const candidate of fresh) state.offered.add(candidate.path)
    wakesOffered += 1
    let rawOutput: unknown
    try {
      rawOutput = await generate(buildFeederJudgePrompt(snapshot, fresh))
    } catch (error) {
      lastJudgeError = boundJudgeError("generate_failed", error instanceof Error ? error.message : String(error))
      deps.log?.("kibitzer feeder judge failed", { sessionID, error: lastJudgeError })
      return { action: "buffered", reason: "judge_failed", judgeCalled: true, enqueued: 0 }
    }
    const outputText = generateTextOf(rawOutput)
    if (outputText === undefined) {
      lastJudgeError = boundJudgeError("generate_failed", "generate-text returned a non-text result")
      return { action: "buffered", reason: "judge_failed", judgeCalled: true, enqueued: 0 }
    }
    const parsed = parseFeederJudgeOutput(outputText)
    if (parsed.kind === "error") {
      lastJudgeError = boundJudgeError(parsed.reason)
      deps.log?.("kibitzer feeder judge output rejected", { sessionID, error: lastJudgeError })
      return { action: "buffered", reason: parsed.reason, judgeCalled: true, enqueued: 0 }
    }
    if (parsed.kind === "silence") return { action: "woke", reason: "judge_silence", judgeCalled: true, enqueued: 0 }

    const candidatePaths = new Set(fresh.map((candidate) => candidate.path))
    const accepted: FeederJudgeNudge[] = []
    const seenPaths = new Set<string>()
    let firstRejection: FeederCandidateRejection | undefined
    for (const nudge of parsed.nudges) {
      if (seenPaths.has(nudge.path)) continue
      const rejection = validateFeederNudge(nudge, {
        candidates: candidatePaths,
        surfaced: state.surfaced,
        acceptedCount: accepted.length,
        maxItems,
      })
      if (rejection !== undefined) {
        firstRejection ??= rejection
        continue
      }
      seenPaths.add(nudge.path)
      accepted.push(nudge)
    }
    if (firstRejection !== undefined) lastJudgeError = boundJudgeError(firstRejection)
    let enqueued = 0
    for (const nudge of accepted) {
      // Surfaced at accept time (mirrors delivery.accept): later wakes can
      // never re-nudge this path in this session, even if the queue is full.
      state.surfaced.add(nudge.path)
      if (deps.queueCount(sessionID) >= (deps.queueCapPerSession ?? 16)) continue
      deps.enqueue({ sessionID, text: renderFeederNudgeBlock(nudge) })
      enqueued += 1
    }
    if (accepted.length > 0) {
      wakesAccepted += 1
      cooldown.charge()
      if (firstRejection === undefined) lastJudgeError = undefined
    }
    return { action: "woke", reason: "judge_nudged", judgeCalled: true, enqueued }
  }

  const serialized = <T>(sessionID: string, run: () => Promise<T>): Promise<T> => {
    const state = stateFor(sessionID)
    const next = state.chain.then(run, run)
    state.chain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  const snapshotForCapture = async (input: {
    sessionID: string
    hookText?: string
    hookToolText?: string
    hookTool?: string
  }): Promise<FeederSnapshot> => {
    const state = stateFor(input.sessionID)
    let rawMessages: unknown[] | undefined
    if (deps.fetchMessages !== undefined) {
      try {
        rawMessages = extractFeederMessages(await deps.fetchMessages(input.sessionID))
      } catch {
        rawMessages = undefined
      }
    }
    const synthetic: unknown[] = []
    if (input.hookText !== undefined && input.hookText.trim().length > 0) {
      synthetic.push({ info: { role: "user" }, parts: [{ type: "text", text: input.hookText }] })
    }
    if (input.hookToolText !== undefined && input.hookToolText.trim().length > 0) {
      synthetic.push({
        info: { role: "assistant" },
        parts: [{ type: "tool", tool: input.hookTool ?? "tool", args: input.hookToolText }],
      })
    }
    if (rawMessages !== undefined && rawMessages.length > 0) {
      const snapshot = buildFeederSnapshot(input.sessionID, [...rawMessages, ...synthetic])
      state.rawEvents = normalizeMessagesToEvents([...rawMessages, ...synthetic])
      return snapshot
    }
    if (synthetic.length > 0) {
      const hookEvents = normalizeMessagesToEvents(synthetic)
      const merged = [...state.rawEvents, ...hookEvents.map((event, index) => ({ ...event, cursor: state.rawEvents.length + index }))]
      state.rawEvents = merged
      return finalizeSnapshot(input.sessionID, merged)
    }
    return finalizeSnapshot(input.sessionID, state.rawEvents)
  }

  return {
    captureAndOffer(input) {
      if (!deps.isEnabled()) {
        return Promise.resolve({ action: "dormant", reason: "kibitzer-disabled", judgeCalled: false, enqueued: 0 })
      }
      return serialized(input.sessionID, async () => {
        const snapshot = await snapshotForCapture(input)
        return offerNow(input.sessionID, snapshot, input.agentID)
      })
    },
    async captureOnly(input) {
      const state = stateFor(input.sessionID)
      await serialized(input.sessionID, async () => {
        let rawMessages: unknown[] | undefined
        if (deps.fetchMessages !== undefined) {
          try {
            rawMessages = extractFeederMessages(await deps.fetchMessages(input.sessionID))
          } catch {
            rawMessages = undefined
          }
        }
        if (rawMessages !== undefined && rawMessages.length > 0) {
          state.rawEvents = normalizeMessagesToEvents(rawMessages)
          return
        }
        if (input.resultText !== undefined && input.resultText.trim().length > 0) {
          const bounded = boundFeederText(input.resultText, KIBITZER_FEEDER_EVENT_CAPS.resultHead)
          state.rawEvents = [
            ...state.rawEvents,
            {
              cursor: state.rawEvents.length,
              kind: "tool_result" as const,
              body: bounded.body,
              truncated: bounded.truncated,
              ...(input.tool !== undefined ? { tool: input.tool } : {}),
              isError: input.isError === true,
            },
          ]
        }
      })
    },
    offerSnapshot(sessionID, snapshot, agentID) {
      return serialized(sessionID, () => offerNow(sessionID, snapshot, agentID))
    },
    status() {
      const dormantReason = dormantReasonNow()
      return {
        active: dormantReason === undefined,
        ...(dormantReason === undefined ? {} : { dormantReason }),
        wakesOffered,
        wakesAccepted,
        ...(lastJudgeError === undefined ? {} : { lastJudgeError }),
      }
    },
    async whenIdle() {
      await Promise.all([...sessions.values()].map((state) => state.chain))
    },
    resetSession(sessionID) {
      // Compaction drops the held snapshot only. Offered and surfaced paths
      // stay marked so the same note cannot re-nudge after compaction.
      const state = sessions.get(sessionID)
      if (state !== undefined) state.rawEvents = []
    },
  }
}
