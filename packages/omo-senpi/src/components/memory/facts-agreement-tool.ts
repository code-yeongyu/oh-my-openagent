import { appendFile } from "@oh-my-opencode/memory-core/fs"
import {
  decideMessage,
  type AgreementMessage,
  DEFAULT_AGREEMENTS_POLICY,
  renderAgreementRefusal,
  parseAgreementRecord,
  type FactsPayload,
} from "@oh-my-opencode/memory-core"
import { Type, type Static } from "typebox"

import { bindAgreementSource, FACTS_AGREEMENT_TOOL_NAME, type AgreementCapacity } from "./facts-agreements"
import { canonicalCall, type FactsRecordTool, type FactsRecordToolResult } from "./facts-record-tool"

export { FACTS_AGREEMENT_TOOL_NAME }
const AGREEMENT_RECORD_LIMIT = 32
const AGREEMENT_RECORD_BYTES = 16 * 1024

const FactsAgreementParams = Type.Object(
  {
    action: Type.Union([Type.Literal("new"), Type.Literal("reaffirm"), Type.Literal("propose-retire")]),
    reason: Type.Optional(
      Type.String({ description: "Why this rule may no longer apply. Required for propose-retire." }),
    ),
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
    "Would this hold for another task next week? Use new for a distinct standing rule. Use reaffirm for a reported breach of a known rule, including a reproach that leaves the act unstated. Use propose-retire with an id and reason to request review without retiring a rule. Skip reminders and automation.",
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
  readonly onFailure?: (reason: string) => void
  readonly state?: { readonly cancelled: boolean }
}

export function createFactsAgreementTool(input: FactsAgreementToolInput): FactsAgreementTool {
  const policy = input.capacity?.policy ?? DEFAULT_AGREEMENTS_POLICY
  const ops = [...(input.capacity?.ops ?? [])]
  const options = { threshold: policy.needsHumanThreshold, limit: policy.maxItems }
  let tail = Promise.resolve()
  let active = true
  let count = 0
  let bytes = 0
  const writes = new Map<string, Promise<FactsRecordToolResult>>()
  const refused = new Set<string>()
  const refuse = (
    args: FactsAgreementParams,
    reason: string,
    mode: "fatal" | "clarify" | "record" = "fatal",
  ): FactsRecordToolResult => {
    const key = canonicalCall(args)
    const repeated = refused.has(key)
    refused.add(key)
    if (mode === "fatal" || (mode === "clarify" && repeated)) input.onFailure?.(reason)
    return { ...result(`Agreement rejected: ${reason}`, true), ...(repeated ? { terminate: true } : {}) }
  }
  const reject = (reason: string): FactsRecordToolResult => {
    input.onFailure?.(reason)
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
            "clarify",
          )
        }
        delete args.id
      } else if (args.action === "reaffirm") {
        delete args.applies
      }
      try {
        const record = parseAgreementRecord(args, count)
        if (record.source?.sentAt !== undefined) return refuse(args, "The parent supplies message times.")
        const bound = bindAgreementSource(record, { ...input.payload, agreementEventVersion: 1 })
        if (!bound.source?.sentAt) return refuse(args, "The original message has no known sent time.")
        const source = bound.source
        const message: AgreementMessage =
          record.action === "new"
            ? { op: "instruction", source, text: record.text, scope: record.applies }
            : record.action === "reaffirm"
              ? { op: "breach", source, id: record.id, ...(record.text && { text: record.text }) }
              : { op: "propose", source, id: record.id, reason: record.reason }
        const line = `${JSON.stringify(record)}\n`
        // The parser constructs the record and source in fixed key order. Share even an in-flight append.
        const prior = writes.get(line)
        if (prior) {
          const answer = await prior
          return answer.isError ? { ...answer, terminate: true } : answer
        }
        if (count >= AGREEMENT_RECORD_LIMIT)
          return reject(`the agreement limit (${AGREEMENT_RECORD_LIMIT}) has been reached`)
        const lineBytes = Buffer.byteLength(line, "utf8")
        if (bytes + lineBytes > AGREEMENT_RECORD_BYTES)
          return reject(`the agreement byte limit (${AGREEMENT_RECORD_BYTES}) has been reached`)
        count++
        bytes += lineBytes
        const number = count
        const write = tail
          .then(async () => {
            const decision = decideMessage(ops, message, options, input.capacity?.picture)
            if (decision.outcome === "unknown-time") return refuse(args, "The original message has no known sent time.")
            if (decision.outcome === "ignored") {
              if (
                record.action !== "new" &&
                !input.knownIds.has(record.id) &&
                !ops.some((op) => "id" in op && op.id === record.id)
              )
                return refuse(args, `no agreement has id ${record.id}. Use a known id or action "new".`)
              return result("No change for this message.", false)
            }
            // A refusal is itself a durable decision. The parent must recheck and commit it.
            await appendFile(input.extractionPath, line, "utf8")
            ops.push(...decision.ops)
            if (decision.outcome === "refuse" && record.action === "new") {
              return result(renderAgreementRefusal({ text: record.text, maxItems: policy.maxItems }), true)
            }
            return result("Agreement queued for the parent to apply (" + number + ").", false)
          })
          .catch((error: unknown) => {
            count--
            bytes -= lineBytes
            writes.delete(line)
            return reject(error instanceof Error ? error.message : String(error))
          })
        tail = write.then(() => undefined)
        writes.set(line, write)
        return write
      } catch (error) {
        if (error instanceof Error && error.name === "AgreementRecordValidationError")
          return refuse(args, error.message, "record")
        return reject(error instanceof Error ? error.message : String(error))
      }
    },
  }
}

function result(text: string, isError: boolean): FactsRecordToolResult {
  return { content: [{ type: "text", text }], details: undefined, ...(isError ? { isError: true } : {}) }
}
