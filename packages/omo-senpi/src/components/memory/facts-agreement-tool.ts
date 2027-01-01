import { appendFile } from "@oh-my-opencode/memory-core/fs"
import {
  extractAgreement,
  resolveAgreementTargets,
  agreementActionFields,
  agreementEvidence,
  cleanAgreementText,
  decode,
  needsAgreementCheck,
  normalizeAgreementText,
  normalizeAgreementSubject,
  parseAgreementProposal,
  DEFAULT_AGREEMENTS_POLICY,
  type AdmissionResult,
  type FactsPayload,
} from "@oh-my-opencode/memory-core"
import { Type, type Static } from "typebox"

import {
  AGREEMENT_RECORD_BYTES,
  AGREEMENT_RECORD_LIMIT,
  FACTS_AGREEMENT_TOOL_NAME,
  type AgreementCapacity,
} from "./facts-agreements"
import { canonicalCall, type FactsRecordTool, type FactsRecordToolResult } from "./facts-record-tool"

export { FACTS_AGREEMENT_TOOL_NAME }

const emptyList = Type.Array(Type.String(), { maxItems: 0 })
const blank = Type.String({ pattern: "^\\s*$" })
const optionalText = (description?: string) =>
  Type.Optional(Type.Union([Type.String(), Type.Null(), emptyList], { description }))

const FactsAgreementParams = Type.Object(
  {
    action: Type.Union([Type.Literal("new"), Type.Literal("broken")]),
    id: optionalText(),
    applies: Type.Optional(
      Type.Union([Type.Literal("global"), Type.Literal("project"), blank, Type.Null(), emptyList], {
        description:
          "Use project only for a specific project, repository or something unique to it. General ways of working are global wherever discussed.",
      }),
    ),
    text: optionalText("One reusable imperative in the person's language. Exclude single-task or PR orders."),
    quote: Type.String({ description: "A word-for-word excerpt of the cited message." }),
    about: optionalText("What this rule applies to."),
    about_message_id: optionalText("Message identifying the subject, including a previous question."),
    except: Type.Optional(Type.Union([Type.Array(Type.String(), { maxItems: 3 }), blank, Type.Null()])),
    until: optionalText("ISO end date only if the person gave an end."),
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
  description: "Report a new standing rule or a breach of an existing rule. Cite the person’s words.",
  parameters: FactsAgreementParams,
}

export type FactsAgreementTool = Omit<FactsRecordTool, "parameters" | "execute" | "prepareArguments"> & {
  readonly parameters: typeof FactsAgreementParams
  readonly prepareArguments: (args: unknown) => unknown
  readonly execute: (toolCallId: string, params: FactsAgreementParams) => Promise<FactsRecordToolResult>
}

type FactsAgreementToolInput = {
  readonly extractionPath: string
  readonly payload: FactsPayload
  readonly capacity?: AgreementCapacity | undefined
  readonly onFailure?: (reason: string) => void
  readonly state?: { readonly cancelled: boolean }
}

export function createFactsAgreementTool(input: FactsAgreementToolInput): FactsAgreementTool {
  const policy = input.capacity?.policy ?? DEFAULT_AGREEMENTS_POLICY
  const base = input.capacity?.ops ?? []
  const provisional = new Set<string>()
  const evidence = agreementEvidence(input.payload)
  let tail = Promise.resolve()
  let active = true
  let count = 0
  let bytes = 0
  const writes = new Map<string, FactsRecordToolResult>()
  const wrongQuotes = new Map<string, number>()
  const refused = new Set<string>()
  const refuse = (key: string, reply: FactsRecordToolResult): FactsRecordToolResult => {
    const repeated = refused.has(key)
    refused.add(key)
    return repeated ? { ...reply, terminate: true } : reply
  }
  const reject = (reason: string): FactsRecordToolResult => {
    input.onFailure?.(reason)
    return result(`Agreement rejected: ${reason}`, true)
  }
  return {
    ...factsAgreementContract,
    label: "Record agreement",
    // Senpi validates required fields before execute. An omitted quote uses the same correction as a blank one.
    prepareArguments: (args) =>
      args && typeof args === "object" && !Array.isArray(args) ? agreementActionFields({ quote: "", ...args }) : args,
    deactivate: () => {
      active = false
    },
    execute: async (_toolCallId, params) => {
      if (!active || input.state?.cancelled === true)
        return result("Agreement rejected: the facts run is no longer active", true)
      const args = { ...params }
      const invalidFields = (message: string) => refuse(canonicalCall(args), result(message, true))
      const write = tail
        .then(async () => {
          const claim = quoteClaim(args)
          const mistakes = wrongQuotes.get(claim) ?? 0
          if (mistakes >= 2) return closedClaim()
          const wrongQuote = () => {
            wrongQuotes.set(claim, mistakes + 1)
            return mistakes ? closedClaim() : checkQuote()
          }
          if (typeof args.quote !== "string" || !args.quote.trim()) return wrongQuote()
          if (args.action !== "new" && args.action !== "broken") return invalidFields("Unknown action.")
          const candidate = resolveAgreementTargets(parseAgreementProposal(args, count), { ops: base, policy })
          if (typeof candidate === "string") return invalidFields(candidate)
          if (candidate.replaces || candidate.conflictsWith) return invalidFields("Cannot edit an existing rule.")
          if (candidate.action === "new" && candidate.id) {
            const known = input.payload.agreements?.find((item) => item.id === candidate.id)
            return invalidFields("Cannot edit rule " + candidate.id + " " + (known?.text ?? ""))
          }
          const { aboutMessageId, ...fields } = candidate
          const line = canonicalCall({ ...fields, about_message_id: aboutMessageId }) + "\n"
          const prior = writes.get(line)
          if (prior) return prior.isError ? { ...prior, terminate: true } : prior
          const ops = base
          const context = { ops, policy, evidence, picture: input.capacity?.picture }
          const decision = extractAgreement(candidate, context)
          if (candidate.aboutMessageId && !evidence(candidate.source.sessionId, candidate.aboutMessageId))
            return invalidFields("Check the subject and cite a message in the payload.")
          if (decision.outcome === "held_not_said") return wrongQuote()
          if (decision.outcome === "admitted" && decision.id) provisional.add(decision.id)
          if (
            decision.ops.length ||
            needsAgreementCheck(decision) ||
            (candidate.action === "broken" && candidate.id && provisional.has(candidate.id))
          ) {
            if (count >= AGREEMENT_RECORD_LIMIT)
              return reject(`the agreement limit (${AGREEMENT_RECORD_LIMIT}) has been reached`)
            const lineBytes = Buffer.byteLength(line, "utf8")
            if (bytes + lineBytes > AGREEMENT_RECORD_BYTES)
              return reject(`the agreement byte limit (${AGREEMENT_RECORD_BYTES}) has been reached`)
            await appendFile(input.extractionPath, line, "utf8")
            count++
            bytes += lineBytes
          }
          const reply = answer(decision, policy.maxItems, candidate.text)
          writes.set(line, reply)
          return reply
        })
        .catch((error: unknown) => {
          if (error instanceof Error && error.name === "AgreementRecordValidationError")
            return invalidFields(error.message)
          return reject(error instanceof Error ? error.message : String(error))
        })
      tail = write.then(() => undefined)
      return write
    },
  }
}

function quoteClaim(args: FactsAgreementParams): string {
  const { action, source, text, about } = args
  if (action !== "new") return canonicalCall([action, source, args.id])
  const fields = decode(typeof text === "string" ? cleanAgreementText(text) : "")
  const subject = (typeof about === "string" && about.trim()) || fields.about
  return canonicalCall([action, source, normalizeAgreementText(fields.text), normalizeAgreementSubject(subject)])
}

function result(text: string, isError: boolean): FactsRecordToolResult {
  return { content: [{ type: "text", text }], details: undefined, ...(isError ? { isError: true } : {}) }
}

function checkQuote(): FactsRecordToolResult {
  return result("Check the quote once because the cited message does not say that.", true)
}

function closedClaim(): FactsRecordToolResult {
  return { ...result("The quote failed twice, so skip this claim.", true), terminate: true }
}

function answer({ outcome, id, ops }: AdmissionResult, limit: number, text: string | undefined): FactsRecordToolResult {
  switch (outcome) {
    case "declined":
      return result("The question is closed.", false)
    case "admitted":
      return result(`Kept the rule as ${id}.`, false)
    case "repeated":
    case "restated":
      return result(id ? `Repeated rule ${id}.` : "This message makes no change.", false)
    case "broken":
      return result(`Recorded a breach of rule ${id}.`, false)
    case "superseded":
    case "proposed":
      return result("Cannot edit an existing rule.", true)
    case "held_other_speaker":
      return result("That rule belongs to another speaker.", true)
    case "held_not_person":
      return result("Skipped a message from a program.", true)
    case "held_task_only":
      return result("Skipped a task-only or expired rule.", false)
    case "held_outdated":
      return result("A newer instruction already applies.", false)
    case "held_ledger_full": {
      const refusal = ops.find((op) => op.op === "refuse")
      return result(
        `The agreement list is full (${limit}), so “${refusal?.text ?? text ?? id ?? "this rule"}” was not kept.`,
        true,
      )
    }
    case "unclear_action": {
      return result("Supply a known rule id for a breach.", true)
    }
    case "unknown_rule":
      return result("Use an existing rule id.", true)
    case "held_not_said":
      return checkQuote()
    case "held_no_target":
      return result("Asked the person about the subject, so cite the message that identifies it if available.", false)
    case "held_conflict":
      return result("Asked the person about a conflict, so skip this rule for this turn.", false)
    case "held_unknown_speaker":
      return result(
        id
          ? "Asked the person to confirm the speaker or time, so skip this proposal."
          : "The speaker or time is unknown, so skip this proposal.",
        false,
      )
  }
}
