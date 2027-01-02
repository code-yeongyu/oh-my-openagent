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
        {
          additionalProperties: false,
          description:
            "Only for scope person. For project omit person or send an empty name and empty aliases if required.",
        },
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
        if (fact.scope === "project" && fact.person && redundantPerson(fact.person, fact.text)) delete fact.person
        const record = parseFactsExtractionRecord({ ...fact, receipt }, count)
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
          if (params.scope === "project" && params.person)
            return reject(
              `${reason}: omit person for project facts or use scope person with a name and aliases for a personal fact.`,
            )
          return reject(
            `${reason}: send a nonempty text, YYYY-MM-DD date and valid scope with person only for personal facts.`,
          )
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

function redundantPerson(person: NonNullable<FactsRecordParams["person"]>, text: string) {
  if (
    typeof text !== "string" ||
    typeof person.name !== "string" ||
    !Array.isArray(person.aliases) ||
    person.aliases.length ||
    Object.keys(person).some((key) => key !== "name" && key !== "aliases")
  )
    return false
  const name = person.name.trim()
  if (!name) return false
  if (/^(?:(?:the )?(?:user|human)|person-unresolved)$/iu.test(name)) return true
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?:은|는|이|가|을|를|의)?(?![\\p{L}\\p{N}])`, "iu").test(text)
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

/** A call's arguments with every object's keys sorted, so a resend that only reorders keys is the same call (#10929). */
export function canonicalCall(value: unknown): string {
  return JSON.stringify(value, (_key, entry: unknown) =>
    entry !== null && typeof entry === "object" && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)))
      : entry,
  )
}
