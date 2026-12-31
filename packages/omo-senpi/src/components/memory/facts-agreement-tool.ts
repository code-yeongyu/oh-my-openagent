import { appendFile } from "@oh-my-opencode/memory-core/fs"
import {
  AgreementRecordValidationError,
  applyAgreementRecords,
  DEFAULT_AGREEMENTS_POLICY,
  renderAgreementRefusal,
  type AgreementExtractionRecord,
  parseAgreementRecord,
  validateAgreementSource,
  type FactsPayload,
} from "@oh-my-opencode/memory-core"
import { Type, type Static } from "typebox"

import type { AgreementCapacity } from "./facts-agreements"
import { canonicalCall, type FactsRecordTool, type FactsRecordToolResult } from "./facts-record-tool"

export const FACTS_AGREEMENT_TOOL_NAME = "record_agreement"
const AGREEMENT_RECORD_LIMIT = 32
const AGREEMENT_RECORD_BYTES = 16 * 1024

const FactsAgreementParams = Type.Object(
  {
    action: Type.Union([Type.Literal("new"), Type.Literal("reaffirm")]),
    id: Type.Optional(Type.String()),
    applies: Type.Optional(
      Type.Union([Type.Literal("global"), Type.Literal("project")], {
        description:
          "Use project only for a specific project, repository or something unique to it. General ways of working are global wherever discussed.",
      }),
    ),
    text: Type.Optional(
      Type.String({
        description: "One reusable imperative in the person's language. Exclude single-task or PR orders.",
      }),
    ),
    date: Type.String(),
    source: Type.Object(
      {
        sessionId: Type.String({
          description: "sessionId of the payload entry containing the user's rule or correction.",
        }),
        messageId: Type.String({
          description: "source_message_id of that user message, from entries, never lead context.",
        }),
      },
      { additionalProperties: false },
    ),
  },
  { additionalProperties: false },
)

type FactsAgreementParams = Static<typeof FactsAgreementParams>

export const factsAgreementContract = {
  name: FACTS_AGREEMENT_TOOL_NAME,
  description:
    "Would this hold for another task next week? Use new for a distinct standing rule. Use reaffirm for a reported breach of a known rule, including a reproach that leaves the act unstated. Skip reminders for next time and automation.",
  parameters: FactsAgreementParams,
}

export type FactsAgreementTool = Omit<FactsRecordTool, "parameters" | "execute"> & {
  readonly parameters: typeof FactsAgreementParams
  readonly execute: (toolCallId: string, params: FactsAgreementParams) => Promise<FactsRecordToolResult>
}

type FactsAgreementToolInput = {
  readonly extractionPath: string
  readonly knownIds: ReadonlySet<string>
  readonly payload: FactsPayload
  readonly capacity?: AgreementCapacity | undefined
  /** `local` only for a typed, deterministic rejection of this run alone; I/O and unknown errors stay shared (#18239). */
  readonly onFailure?: (reason: string, kind?: "local" | "shared") => void
  readonly state?: { readonly cancelled: boolean }
}

export function createFactsAgreementTool(input: FactsAgreementToolInput): FactsAgreementTool {
  const policy = input.capacity?.policy ?? DEFAULT_AGREEMENTS_POLICY
  const items =
    input.capacity?.items ?? (input.payload.agreements ?? []).map((item) => ({ ...item, status: "active" as const }))
  const staged: AgreementExtractionRecord[] = []
  let active = true
  let count = 0
  let bytes = 0
  const writes = new Map<string, Promise<FactsRecordToolResult>>()
  const refused = new Set<string>()
  const refuse = (
    args: FactsAgreementParams,
    reason: string,
    clarify: boolean | "local" = false,
  ): FactsRecordToolResult => {
    const key = canonicalCall(args)
    const repeated = refused.has(key)
    refused.add(key)
    if (clarify !== true || repeated) input.onFailure?.(reason, "local")
    return { ...result(`Agreement rejected: ${reason}`, true), ...(repeated ? { terminate: true } : {}) }
  }
  const reject = (reason: string, kind: "local" | "shared" = "shared"): FactsRecordToolResult => {
    input.onFailure?.(reason, kind)
    return result(`Agreement rejected: ${reason}`, true)
  }
  return {
    ...factsAgreementContract,
    label: "Record agreement",
    deactivate: () => {
      active = false
    },
    execute: async (_toolCallId, params) => {
      if (!active || input.state?.cancelled === true)
        return result("Agreement rejected: the facts run is no longer active", true)
      // An existing id makes the intended action unclear. Allow a corrected call even in a guarded run.
      const args = { ...params }
      if (args.action === "new") {
        if (args.id !== undefined && input.knownIds.has(args.id)) {
          const known = input.payload.agreements?.find((item) => item.id === args.id)
          return refuse(
            args,
            `Existing agreement ${args.id} is ${JSON.stringify(known?.text)}. ` +
              `If the person says you broke it, use reaffirm with that id. For a distinct rule, use new without an id. Skip a reminder.`,
            true,
          )
        }
        delete args.id
      } else if (args.action === "reaffirm") {
        delete args.applies
      }
      try {
        const record = parseAgreementRecord(args, count)
        validateAgreementSource(record, { ...input.payload, agreementEventVersion: 1 })
        if (record.action === "reaffirm" && !input.knownIds.has(record.id)) {
          return refuse(
            args,
            `no agreement has id ${record.id}; use one of the ids in the payload's agreements, or action "new"`,
            "local",
          )
        }
        const line = `${JSON.stringify(record)}\n`
        // The parser constructs the record and source in fixed key order. Share even an in-flight append.
        const prior = writes.get(line)
        if (prior) return prior
        if (count >= AGREEMENT_RECORD_LIMIT)
          return reject(`the agreement limit (${AGREEMENT_RECORD_LIMIT}) has been reached`, "local")
        const lineBytes = Buffer.byteLength(line, "utf8")
        if (bytes + lineBytes > AGREEMENT_RECORD_BYTES)
          return reject(`the agreement byte limit (${AGREEMENT_RECORD_BYTES}) has been reached`, "local")
        // A slot can be taken by an earlier call in this batch. Use the same committed
        // candidates and source receipts as the parent, including any earlier reaffirmations.
        if (record.action === "new" && items.length + staged.length >= policy.maxItems) {
          const preview = applyAgreementRecords(items, [...staged, record], policy, input.capacity?.receipts)
          const refusal = preview.events.find((event) => event.kind === "refused")
          if (refusal) {
            const notice = { text: record.text, maxItems: policy.maxItems, eventKey: refusal.eventKey }
            const repeated = refused.has(line)
            refused.add(line)
            if (!repeated) await input.capacity?.onRefusal(notice)
            return { ...result(renderAgreementRefusal(notice), true), ...(repeated ? { terminate: true } : {}) }
          }
        }
        staged.push(record)
        count += 1
        bytes += lineBytes
        const recordNumber = count
        const write = appendFile(input.extractionPath, line, "utf8").then(
          () => result(`Agreement queued for the parent to apply (${recordNumber}).`, false),
          (error: unknown) => {
            staged.splice(staged.indexOf(record), 1)
            writes.delete(line)
            return reject(error instanceof Error ? error.message : String(error))
          },
        )
        writes.set(line, write)
        return write
      } catch (error) {
        // Only the typed validation error is local; an unknown error is shared and
        // must not earn an extra selection (#18239).
        if (error instanceof AgreementRecordValidationError) return refuse(args, error.message)
        return reject(error instanceof Error ? error.message : String(error))
      }
    },
  }
}

function result(text: string, isError: boolean): FactsRecordToolResult {
  return { content: [{ type: "text", text }], details: undefined, ...(isError ? { isError: true } : {}) }
}
