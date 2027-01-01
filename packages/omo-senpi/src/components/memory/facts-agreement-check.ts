import {
  admitAgreement,
  agreementQuote,
  DEFAULT_AGREEMENTS_POLICY,
  factsRecordsHash,
  parseAgreementProposalsJsonl,
  resolveAgreementTargets,
  needsAgreementCheck,
  type AgreementCheck,
  type FactsPayload,
  type TranscriptEntry,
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
  const checks: Record<string, AgreementCheck> = {}
  const ops = [...(capacity?.ops ?? [])]
  const policy = capacity?.policy ?? DEFAULT_AGREEMENTS_POLICY
  const records = parseAgreementProposalsJsonl(raw, payload, () => {})
  for (const record of records) {
    const candidate = resolveAgreementTargets(record.candidate, { ops, policy })
    if (typeof candidate === "string") continue
    const context = { ops, policy, picture: capacity?.picture, evidence: record.evidence }
    let decision = admitAgreement(candidate, context)
    const key = factsRecordsHash([], [record])
    if (needsAgreementCheck(decision.outcome)) {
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
      const check = confirmation(answer, cited.text, previous)
      if (!check) continue
      checks[key] = check
      if (check === "no_target") decision = admitAgreement(candidate, { ...context, missingMatter: true })
    } else if (!checks[key]) checks[key] = "bypass"
    ops.push(...decision.ops)
  }
  return checks
}

function confirmation(answer: string | undefined, text: string, previous: TranscriptEntry | null) {
  if (!answer) return
  try {
    const result: unknown = JSON.parse(answer)
    if (
      !result ||
      typeof result !== "object" ||
      !("holds_again" in result) ||
      result.holds_again !== "yes" ||
      !("words" in result) ||
      typeof result.words !== "string"
    )
      return
    const question = previous?.kind === "assistant" && /[?？]/u.test(previous.text) ? previous.text : undefined
    if (!agreementQuote(result.words, text) && !agreementQuote(result.words, question)) return
    const matter = "matter" in result && typeof result.matter === "string" ? result.matter : undefined
    return agreementQuote(matter, text) ||
      agreementQuote(matter, previous && "text" in previous ? previous.text : undefined)
      ? "yes"
      : "no_target"
  } catch {
    return
  }
}
