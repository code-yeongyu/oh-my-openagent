import {
  admitAgreement,
  agreementQuote,
  DEFAULT_AGREEMENTS_POLICY,
  factsRecordsHash,
  parseAgreementProposalsJsonl,
  resolveAgreementTargets,
  type FactsPayload,
} from "@oh-my-opencode/memory-core"
import { AGREEMENT_RECORD_BYTES, AGREEMENT_RECORD_LIMIT, type AgreementCapacity } from "./facts-agreements"
import { canonicalCall } from "./facts-record-tool"

export async function checkAgreements(
  raw: string,
  payload: FactsPayload,
  capacity: AgreementCapacity | undefined,
  ask: (prompt: string) => Promise<string | undefined>,
) {
  if (
    Buffer.byteLength(raw) > AGREEMENT_RECORD_BYTES ||
    raw.split("\n").filter((line) => line.trim()).length > AGREEMENT_RECORD_LIMIT
  )
    throw Error("Agreement proposals exceed the extraction limits")
  const checks: Record<string, "yes" | "bypass"> = {}
  const ops = [...(capacity?.ops ?? [])]
  const policy = capacity?.policy ?? DEFAULT_AGREEMENTS_POLICY
  const records = parseAgreementProposalsJsonl(raw, payload, () => {})
  for (const record of records) {
    const candidate = resolveAgreementTargets(record.candidate, { ops, policy })
    if (typeof candidate === "string") continue
    const decision = admitAgreement(candidate, { ops, policy, picture: capacity?.picture, evidence: record.evidence })
    const key = factsRecordsHash([], [record])
    if (decision.outcome === "admitted" || decision.outcome === "superseded") {
      const { sessionId, messageId } = candidate.source
      const entry = payload.entries.find(
        (e) =>
          e.sessionId === sessionId &&
          e.entries.some((row) => row.source_message_id === messageId && row.kind === "user"),
      )
      if (!entry) continue
      const i = entry.entries.findIndex((row) => row.source_message_id === messageId && row.kind === "user")
      const cited = entry.entries[i]
      if (cited?.kind !== "user") continue
      // A private lead identifies a subject. Only turns shipped in this payload can supply words.
      const previous = cited.previous_message_id
        ? (payload.entries
            .filter((e) => e.sessionId === sessionId)
            .flatMap((e) => e.entries)
            .find((row) => row.source_message_id === cited.previous_message_id) ?? null)
        : (entry.entries[i - 1] ?? null)
      const { aboutMessageId, conflictsWith, ...fields } = candidate
      const proposal = JSON.parse(
        canonicalCall({ ...fields, about_message_id: aboutMessageId, conflicts_with: conflictsWith }),
      )
      const answer = await ask(JSON.stringify({ previous, cited, proposal }, null, 2))
      if (
        !confirmed(
          answer,
          cited.text,
          previous?.kind === "assistant" && /[?？]/u.test(previous.text) ? previous.text : undefined,
        )
      )
        continue
      checks[key] = "yes"
    } else if (!checks[key]) checks[key] = "bypass"
    ops.push(...decision.ops)
  }
  return checks
}

function confirmed(answer: string | undefined, text: string, question?: string) {
  if (!answer) return false
  try {
    const result: unknown = JSON.parse(answer)
    return (
      !!result &&
      typeof result === "object" &&
      "holds_again" in result &&
      result.holds_again === "yes" &&
      "words" in result &&
      typeof result.words === "string" &&
      !!(agreementQuote(result.words, text) || agreementQuote(result.words, question))
    )
  } catch {
    return false
  }
}
