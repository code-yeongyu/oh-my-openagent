import type { AgentToolResult, ToolDefinition } from "@code-yeongyu/senpi"
import { join } from "node:path"
import { appendFile } from "@oh-my-opencode/memory-core/fs"
import {
  FactsExtractionValidationError,
  TranscriptJournal,
  parseFactsExtractionRecord,
  redactSecretLikeMaterial,
  resolveClaimReceipt,
  transcriptOriginOf,
  transcriptSenderOf,
  USER_QUOTE_RULE,
  type ConsentExchange,
  type FactsPayload,
  type TranscriptEntry,
} from "@oh-my-opencode/memory-core"
import { Type, type Static } from "typebox"

export const FACTS_RECORD_TOOL_NAME = "record_fact"

const FactsRecordParams = Type.Object(
  {
    scope: Type.Union([Type.Literal("person"), Type.Literal("project")]),
    person: Type.Optional(
      Type.Object(
        {
          name: Type.String(),
          aliases: Type.Array(Type.String()),
        },
        { additionalProperties: false, description: "Only for scope person. Omit this field for scope project." },
      ),
    ),
    text: Type.String(),
    date: Type.String(),
    source: Type.Optional(
      Type.Union([Type.Literal("user"), Type.Literal("agent"), Type.Literal("inferred")], {
        description:
          "Who the fact came from: user (the user said it), agent (an assistant suggestion or statement), inferred (a conclusion drawn from the conversation). Omitted means inferred.",
      }),
    ),
    user_quote: Type.Optional(Type.String({ description: USER_QUOTE_RULE })),
  },
  { additionalProperties: false },
)

type FactsRecordParams = Static<typeof FactsRecordParams>
export const factsRecordContract = {
  name: FACTS_RECORD_TOOL_NAME,
  description: "Record one durable fact extracted from the supplied conversation payload.",
  parameters: FactsRecordParams,
}
export type FactsRecordToolResult = AgentToolResult<undefined> & { readonly isError?: boolean }
export type FactsRecordTool = Omit<
  ToolDefinition<typeof FactsRecordParams, undefined>,
  "execute" | "renderCall" | "renderResult"
> & {
  readonly execute: (toolCallId: string, params: FactsRecordParams) => Promise<FactsRecordToolResult>
  readonly deactivate: () => void
}

type FactsRecordToolInput = {
  readonly extractionPath: string
  /** Each user message in the payload that directly answered an assistant message; a `user` claim must quote one whole reply. */
  readonly exchanges: readonly ConsentExchange[]
  readonly maxRecords?: number
  readonly maxBytes?: number
  /** Every call counts, rejected ones too: it bounds the model's tool turns, not only the records kept. */
  readonly maxCalls?: number
  readonly onCall?: () => void
  readonly onFailure?: (reason: string) => void
  /**
   * One source-preserving correction for a validation refusal (#18238): the first refused call is reported
   * here instead of `onFailure`, and only a recorded fact with the same text, date, source and person
   * identity (name and aliases) clears it, so its scope may change only to match that person. Changing,
   * adding or removing the person, any further refusal, or finishing with the correction still pending
   * stays a failure and saves nothing for that call.
   */
  readonly correction?: {
    readonly onRefused: (reason: string) => void
    readonly onCorrected: () => void
  }
  readonly state?: { readonly cancelled: boolean }
}

export function createFactsRecordTool(input: FactsRecordToolInput): FactsRecordTool {
  let active = true
  let count = 0
  let bytes = 0
  let calls = 0
  let ended = false
  // A model that resends a call the validator already refused will resend it until the deadline
  // (#10918). The second identical refusal ends the run instead; the facts recorded so far commit.
  const refused = new Set<string>()
  // The one correction an oversized run may make (#18238), keyed by the refused fact's text, date and source
  // and tied to its person identity, so only fixing the scope to match that person clears it; a correction
  // that swaps, adds or drops the person would save the fact in the wrong place. `correctionUsed` keeps it
  // to one per run.
  let pendingCorrection: { readonly key: string; readonly identity: string; readonly text: string } | undefined
  let correctionUsed = false
  const reject = (reason: string): FactsRecordToolResult => {
    input.onFailure?.(reason)
    return errorResult(reason)
  }
  return {
    ...factsRecordContract,
    label: "Record fact",
    deactivate: () => {
      active = false
    },
    execute: async (_toolCallId, params) => {
      if (!active || input.state?.cancelled === true) return errorResult("the facts run is no longer active")
      if (ended) return { ...errorResult("the facts run has ended; stop calling record_fact"), terminate: true }
      if (input.maxCalls !== undefined && calls >= input.maxCalls) {
        return reject(`the facts tool-call limit (${input.maxCalls}) has been reached`)
      }
      calls += 1
      input.onCall?.()
      if (input.maxRecords !== undefined && count >= input.maxRecords) {
        return reject(`the facts run limit (${input.maxRecords}) has been reached`)
      }
      try {
        const { source, user_quote: userQuote, ...fact } = params
        const receipt = resolveClaimReceipt({ source, userQuote }, input.exchanges)
        const record = parseFactsExtractionRecord({ ...fact, receipt }, count)
        // Same fact text under another person (or none) is the refused fact routed elsewhere, whatever
        // date or source it now carries: refuse it before it saves, and end the run fail-closed.
        if (
          pendingCorrection !== undefined &&
          pendingCorrection.text === params.text.trim() &&
          pendingCorrection.identity !== recordIdentity(record)
        ) {
          ended = true
          return {
            ...reject(
              "the correction changed, added or removed the refused fact's person, so the facts run ends here without saving it",
            ),
            terminate: true,
          }
        }
        const line = `${JSON.stringify(record)}\n`
        const lineBytes = Buffer.byteLength(line, "utf8")
        if (input.maxBytes !== undefined && bytes + lineBytes > input.maxBytes) {
          return reject(`the facts byte limit (${input.maxBytes}) has been reached`)
        }
        // Reserve before the asynchronous append: parallel tool calls share the same budget.
        count += 1
        bytes += lineBytes
        const recordNumber = count
        await appendFile(input.extractionPath, line, "utf8")
        if (pendingCorrection !== undefined && pendingCorrection.key === correctionKey(params)) {
          pendingCorrection = undefined
          input.correction?.onCorrected()
        }
        return {
          content: [{ type: "text", text: `Fact recorded (${recordNumber}).` }],
          details: undefined,
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        if (!(error instanceof FactsExtractionValidationError)) return reject(reason)
        const call = canonicalCall(params)
        if (!refused.has(call)) {
          refused.add(call)
          const identity = correctionIdentity(params)
          if (input.correction !== undefined && !correctionUsed && identity !== undefined) {
            correctionUsed = true
            pendingCorrection = { key: correctionKey(params), identity, text: params.text.trim() }
            input.correction.onRefused(reason)
            return errorResult(
              `${reason}. Fix this call, keeping its text, date, source and person (name and aliases); only the scope may change to match that person, and the same call will not be accepted`,
            )
          }
          if (input.correction !== undefined) {
            ended = true
            return {
              ...reject(`${reason}. This run allows one correction, so the facts run ends here`),
              terminate: true,
            }
          }
          return reject(`${reason}. Fix this call or skip this fact; the same call will not be accepted`)
        }
        ended = true
        return {
          ...reject(
            `${reason}. This exact call was already refused, so the facts run ends here; facts recorded so far are kept`,
          ),
          terminate: true,
        }
      }
    },
  }
}

type Answers = Map<string, string | null>

function collectAnswers(rows: readonly TranscriptEntry[], answers: Answers) {
  for (const row of rows) {
    if (row.kind !== "user" || !row.previous_message_id) continue
    const prior = answers.get(row.previous_message_id)
    if (prior === undefined) answers.set(row.previous_message_id, row.source_message_id)
    else if (prior !== row.source_message_id) answers.set(row.previous_message_id, null)
  }
}

export async function journalExchanges(payload: FactsPayload, transcripts: string): Promise<ConsentExchange[]> {
  const snapshots = new Map<string, Answers>()
  for (const id of new Set(payload.entries.map((entry) => entry.conversationId))) {
    const journal = new TranscriptJournal({ journalDir: join(transcripts, id) })
    const rows = await journal.readEntriesSnapshot().catch(() => [])
    if (!rows.length) continue
    const answers: Answers = new Map()
    collectAnswers(rows, answers)
    snapshots.set(id, answers)
  }
  return payloadExchanges(payload, snapshots)
}

// - A predecessor lost to consumption or compaction leaves consent unproven unless the run has a lead.
// - Approval just before a fork counts there too because the same person answered the same proposal.
// - Two answers, even two approvals, require another question. Legacy rows without a predecessor withdraw nothing.
// - A shorter rebuilt journal can still cause re-extraction, as it could before attribution.
// - Once a write is planned its receipts are fixed.
export function payloadExchanges(payload: FactsPayload, snapshots?: ReadonlyMap<string, Answers>): ConsentExchange[] {
  const exchanges: ConsentExchange[] = []
  for (const [id, batches] of Map.groupBy(payload.entries, (entry) => entry.conversationId)) {
    if (snapshots && !snapshots.has(id)) continue
    const answers: Answers = snapshots?.get(id) ?? new Map()
    const messages = new Map<string, TranscriptEntry>()
    for (const { entries } of batches) {
      collectAnswers(entries, answers)
      for (const row of entries) if (row.kind !== "reasoning") messages.set(row.source_message_id, row)
    }
    for (const { entries, lead } of batches) {
      for (const [index, item] of entries.entries()) {
        if (item.kind !== "user" || !item.previous_message_id || !item.text.trim()) continue
        if (answers.get(item.previous_message_id) !== item.source_message_id) continue
        const previous = messages.get(item.previous_message_id) ?? (index === 0 ? lead : undefined)
        if (
          previous?.kind === "assistant" &&
          entries.indexOf(previous) < index &&
          previous.source_message_id === item.previous_message_id &&
          previous.text.trim() &&
          transcriptOriginOf(item) === "person" &&
          transcriptSenderOf(item) === undefined
        )
          exchanges.push({ proposal: redactSecretLikeMaterial(previous.text), reply: item.text })
      }
    }
  }
  return exchanges
}

function errorResult(reason: string): FactsRecordToolResult {
  return {
    content: [{ type: "text", text: `Fact rejected: ${reason}` }],
    details: undefined,
    isError: true,
  }
}

/**
 * The person identity a correction must preserve, when the refusal is one a correction can fix without
 * changing the fact itself: its text and date already parse and its person, if any, is unambiguous (#18238).
 * A partial person (aliases with no name) or a malformed one has no identity to tie the correction to, so
 * it is not correctable and the refusal fails closed instead.
 */
function correctionIdentity(params: FactsRecordParams): string | undefined {
  if (typeof params.text !== "string" || params.text.trim().length === 0) return undefined
  if (
    typeof params.date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(params.date) ||
    new Date(`${params.date}T00:00:00.000Z`).toISOString().slice(0, 10) !== params.date
  ) {
    return undefined
  }
  return personIdentity(params.person)
}

/** A parsed record's person identity; a project record carries none, so scope follows the identity. */
function recordIdentity(record: ReturnType<typeof parseFactsExtractionRecord>): string {
  return personIdentity(record.scope === "person" ? record.person : undefined) ?? ""
}

/**
 * Name and aliases as one identity, folded the way person routing folds aliases (NFKC, case, surrounding
 * space), with empty aliases dropped. The name stays distinct from the aliases: swapping them would mint
 * a different person. `undefined` when the shape carries no unambiguous identity.
 */
function personIdentity(person: unknown): string | undefined {
  if (person === undefined) return canonicalCall({ name: "", aliases: [] })
  if (person === null || typeof person !== "object" || Array.isArray(person)) return undefined
  const { name, aliases } = person as { readonly name?: unknown; readonly aliases?: unknown }
  if (name !== undefined && typeof name !== "string") return undefined
  if (aliases !== undefined && (!Array.isArray(aliases) || aliases.some((alias) => typeof alias !== "string"))) {
    return undefined
  }
  const foldedName = foldName(name ?? "")
  const foldedAliases = [...new Set((aliases ?? []).map(foldName).filter((alias) => alias.length > 0))].sort()
  if (foldedName.length === 0 && foldedAliases.length > 0) return undefined
  return canonicalCall({ name: foldedName, aliases: foldedAliases })
}

function foldName(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim()
}

/** What a correction must preserve besides the person: the fact's text (as stored, trimmed), date and source. */
function correctionKey(params: FactsRecordParams): string {
  return canonicalCall({
    text: typeof params.text === "string" ? params.text.trim() : params.text,
    date: params.date,
    source: params.source ?? "inferred",
    user_quote: params.user_quote ?? "",
  })
}

/** A call's arguments with every object's keys sorted, so a resend that only reorders keys is the same call (#10929). */
export function canonicalCall(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry !== null && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))
      : entry,
  )
}
