import {
  admitAgreement,
  BatchExtensions,
  agreementTargetScope,
  agreementQuote,
  DEFAULT_AGREEMENTS_POLICY,
  factsRecordsHash,
  parseAgreementProposalsJsonl,
  projectAgreements,
  decode,
  resolveAgreementTargets,
  needsAgreementCheck,
  type AgreementCheck,
  type FactsPayload,
  type TranscriptEntry,
} from "@oh-my-opencode/memory-core"
import { AGREEMENT_RECORD_BYTES, AGREEMENT_RECORD_LIMIT, type AgreementCapacity } from "./facts-agreements"
import { canonicalCall } from "./facts-record-tool"

// Resolve all names on the original ledger, before any provisional edit can move an id.
function disputes(records: ReturnType<typeof parseAgreementProposalsJsonl>, capacity: AgreementCapacity | undefined) {
  const result = new Map<(typeof records)[number], string[] | null>()
  if (!capacity) return result
  const verb = (text = "") => text.trim().toLowerCase().replace(/\s+/gu, " ")
  const rows = projectAgreements(capacity.ops, { threshold: capacity.policy.needsHumanThreshold }).rows
  const members = records.flatMap((record) => {
    const { candidate, evidence } = record
    const { action, replaces, conflictsWith, id, source } = candidate
    const target = action === "extend" || action === "restate" ? id : (replaces ?? conflictsWith)
    const row = target && rows.find((row) => row.ids.includes(target))
    if (!row) return []
    const said = evidence(source.sessionId, source.messageId)
    if (said?.origin !== "person" || !said.sentAt) return []
    const { outcome, checkReplacement } = admitAgreement(candidate, { ...capacity, evidence })
    const change = outcome === "superseded" || outcome === "held_conflict"
    if (!change && outcome !== "restated" && outcome !== "repeated") return []
    const key = JSON.stringify([source.messageId, Date.parse(said.sentAt), row.id])
    const position = said.text?.indexOf(candidate.quote) ?? -1
    // A standalone conflict also needs its subject when its verb names another active rule.
    const separate =
      outcome === "held_conflict" &&
      !checkReplacement &&
      candidate.conflictsWith &&
      rows.some((other) => other !== row && verb(decode(other.text).text) === verb(candidate.text))
    return [{ key, record, position, change, separate }]
  })
  for (const group of Map.groupBy(members, (m) => m.key).values()) {
    if (group.length === 1 ? !group[0]?.separate : !group.some((m) => m.change)) continue
    group.sort(
      (a, b) =>
        a.position - b.position || canonicalCall(a.record.candidate).localeCompare(canonicalCall(b.record.candidate)),
    )
    for (const { record } of group) result.set(record, null)
    const first = group[0]
    if (first)
      result.set(
        first.record,
        group.map((m) => m.record.candidate.quote),
      )
  }
  return result
}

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
  let unanswered = false
  const checks: Record<string, AgreementCheck> = {}
  const extensions = new BatchExtensions()
  const ops = [...(capacity?.ops ?? [])]
  const policy = capacity?.policy ?? DEFAULT_AGREEMENTS_POLICY
  const parsed = parseAgreementProposalsJsonl(raw, payload, () => {})
  const records = [...new Map(parsed.map((record) => [factsRecordsHash([], [record]), record])).values()]
  const grouped = disputes(records, capacity)
  for (const record of records) {
    const dispute = grouped.get(record)
    if (dispute === null) continue
    const candidate = resolveAgreementTargets(extensions.resolve(record.candidate), { ops, policy })
    if (typeof candidate === "string") continue
    const context = { ops, policy, picture: capacity?.picture, evidence: record.evidence, dispute }
    let decision = admitAgreement(candidate, context)
    if (candidate.action === "extend" && decision.outcome === "unknown_rule") {
      unanswered = true
      continue
    }
    const key = factsRecordsHash([], [record])
    const scope = agreementTargetScope(candidate, context)
    if (dispute) checks[key] = { verdict: "conflict", quotes: dispute }
    else if (needsAgreementCheck(decision)) {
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
      if (!check) unanswered = true
      if (!check || check === "no") continue
      checks[key] = scope ? { verdict: check, scope } : check
      if (check === "no_target") decision = admitAgreement(candidate, { ...context, missingMatter: true })
    } else if (!checks[key]) checks[key] = scope ? { verdict: "bypass", scope } : "bypass"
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
    if (!matter) return "no_target"
    const named = new Set(matterWords(matter))
    const mentions = (turn: string) => matterWords(turn).some((word) => named.has(word))
    return mentions(text) || (previous && "text" in previous && mentions(previous.text)) ? "yes" : "no_target"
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
