import {
  admitBatchProposal,
  BatchExtensions,
  agreementTargetScope,
  agreementQuote,
  DEFAULT_AGREEMENTS_POLICY,
  factsRecordsHash,
  parseAgreementProposalsJsonl,
  agreementDisputes,
  splitHeldExtensions,
  resolveAgreementTargets,
  needsAgreementCheck,
  type AgreementCheck,
  type FactsPayload,
  type TranscriptEntry,
} from "@oh-my-opencode/memory-core"
import { AGREEMENT_RECORD_BYTES, AGREEMENT_RECORD_LIMIT, type AgreementCapacity } from "./facts-agreements"
import { confirmationPrompt } from "./facts-agreement-prompts"
import { canonicalCall } from "./facts-record-tool"

export async function checkAgreements(
  raw: string,
  payload: FactsPayload,
  capacity: AgreementCapacity | undefined,
  ask: (prompt: string, systemPrompt: string) => Promise<string | undefined>,
) {
  if (
    Buffer.byteLength(raw) > AGREEMENT_RECORD_BYTES ||
    raw.split("\n").filter((line) => line.trim()).length > AGREEMENT_RECORD_LIMIT
  )
    throw Error("Agreement proposals exceed the extraction limits")
  let unanswered = false
  const checks: Record<string, AgreementCheck> = {}
  const extensions = new BatchExtensions()
  const ops = [...(capacity?.ops ?? [])]
  const start = ops.length
  const policy = capacity?.policy ?? DEFAULT_AGREEMENTS_POLICY
  const records = parseAgreementProposalsJsonl(raw, payload, () => {})
  const grouped = agreementDisputes(records, capacity)
  for (let record = records.shift(); record; record = records.shift()) {
    const group = grouped.get(record)
    if (group === null) continue
    const key = factsRecordsHash([], [record])
    if (group && "kind" in group) {
      checks[key] = { verdict: "bypass", group }
      continue
    }
    const original = group ? { ...record.candidate, about: group.about } : record.candidate
    const candidate = resolveAgreementTargets(extensions.resolve(original), { ops, policy })
    if (typeof candidate === "string") continue
    const context = { ops, policy, picture: capacity?.picture, evidence: record.evidence }
    let decision = admitBatchProposal(candidate, context, start, group?.quotes)
    const separate = splitHeldExtensions(record, group, decision)
    if (separate) {
      records.unshift(...separate)
      continue
    }
    if (candidate.action === "extend" && decision.outcome === "unknown_rule") {
      unanswered = true
      continue
    }
    const scope = agreementTargetScope(candidate, context)
    if (needsAgreementCheck(decision)) {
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
      if (group) proposal.quotes = group.quotes
      const answer = await ask(
        JSON.stringify({ previous, cited, proposal }, null, 2),
        confirmationPrompt(decision.scopeChange),
      )
      const check = confirmation(answer, cited.text, previous)
      if (!check) unanswered = true
      if (!check || check === "no") continue
      const { verdict } = check
      const approvedScope = check.changesScope ? decision.scopeChange : undefined
      checks[key] =
        scope || group || approvedScope ? { verdict, scope, group, ...(approvedScope && { approvedScope }) } : verdict
      if (verdict === "no_target" || (decision.scopeChange && !approvedScope))
        decision = admitBatchProposal(
          candidate,
          { ...context, missingMatter: verdict === "no_target", approvedScope: approvedScope ?? null },
          start,
          group?.quotes,
        )
    } else if (!checks[key]) checks[key] = scope || group ? { verdict: "bypass", scope, group } : "bypass"
    extensions.record(candidate, decision)
    ops.push(...decision.ops)
  }
  return { checks, unanswered }
}

function confirmation(answer: string | undefined, text: string, previous: TranscriptEntry | null) {
  if (!answer) return
  try {
    const result: unknown = JSON.parse(answer)
    if (!result || typeof result !== "object" || !("holds_again" in result)) return
    if (result.holds_again === "no" || result.holds_again === "unsure") return "no"
    if (result.holds_again !== "yes" || !("words" in result) || typeof result.words !== "string") return
    const question = previous?.kind === "assistant" && /[?？]/u.test(previous.text) ? previous.text : undefined
    if (!agreementQuote(result.words, text) && !agreementQuote(result.words, question)) return
    const matter = "matter" in result && typeof result.matter === "string" ? result.matter : undefined
    const changesScope = "changes_scope" in result && result.changes_scope === "yes"
    if (!matter) return { verdict: "no_target", changesScope } as const
    const named = new Set(matterWords(matter))
    const mentions = (turn: string) => matterWords(turn).some((word) => named.has(word))
    const namedMatter = mentions(text) || (previous && "text" in previous && mentions(previous.text))
    return { verdict: namedMatter ? "yes" : "no_target", changesScope } as const
  } catch {
    return
  }
}

// Only the matter tolerates inflection. Shorter names must match as whole words.
const functionWords = new Set(
  (
    "a an the and or but nor so if as of to from for on in into at with without by about between through " +
    "this that these those it its them they their theirs there here such same one ones something anything itself themselves " +
    "is am are was were be been being do does did have has had i me my we us our you your he she his her " +
    "이 그 저 것 거 및 또 그리고 또는 혹은 이나 와 과 하고 에 에서 하지만 그러나 그래서"
  ).split(" "),
)

// Korean particles can attach directly to a demonstrative.
const pointingWord =
  /^(?:[이그저](?:것|거|건|걸|게|런|쪽)|여기|거기|저기)(?:들)?(?:이|가|은|는|을|를|도|만|에|에서|의|와|과|으로|로|까지|부터|처럼|에게|한테|보다|조차|마저|밖에|마다|뿐|나|랑|하고|께|만큼|라도|든지|대로|마냥|요)*$/u

function matterWords(text: string): string[] {
  const words =
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  return words
    .filter((word) => !functionWords.has(word) && !pointingWord.test(word))
    .map((word) => word.match(/^[가-힣]{2}|^\p{L}{4}/u)?.[0] ?? word)
}
