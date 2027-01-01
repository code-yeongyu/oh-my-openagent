import {
  extractAgreement,
  mentionsLiveRule,
  readLedger,
  GitMemoryRepo,
  type FactsQueueEntry,
  agreementQuote,
  DEFAULT_AGREEMENTS_POLICY,
  factsRecordsHash,
  parseAgreementProposalsJsonl,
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
  const wishes = new Set<TranscriptEntry>()
  const checks: Record<string, AgreementCheck> = {}
  const ops = [...(capacity?.ops ?? [])]
  const policy = capacity?.policy ?? DEFAULT_AGREEMENTS_POLICY
  const records = parseAgreementProposalsJsonl(raw, payload, () => {})
  for (const record of records) {
    const { candidate, evidence } = record
    const decision = extractAgreement(candidate, { ops, policy, evidence, picture: capacity?.picture })
    let answer: AgreementCheck = "bypass"
    if (decision.touched || needsAgreementCheck(decision)) {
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
      const existing = decision.touched ? payload.agreements?.find((row) => row.id === decision.touched) : undefined
      const response = await ask(
        JSON.stringify({ previous, cited, proposal, existing }, null, 2),
        confirmationPrompt(!!decision.touched),
      )
      const check = confirmation(response, cited.text, previous, !!decision.touched)
      if (!check) unanswered = true
      if (!check || check === "no") continue
      if (decision.touched) wishes.add(cited)
      answer = decision.touched ? { verdict: "wish", target: decision.touched } : check.verdict
    }
    checks[factsRecordsHash([], [record])] = answer
  }
  return { checks, unanswered, wishes }
}

function confirmation(answer: string | undefined, text: string, previous: TranscriptEntry | null, wish: boolean) {
  if (!answer) return
  try {
    const result: unknown = JSON.parse(answer)
    if (!result || typeof result !== "object") return
    const duration = wish ? "after_end" in result && result.after_end : "holds_again" in result && result.holds_again
    if (duration === "no" || duration === "unsure") return "no"
    if (duration !== "yes" || !("words" in result) || typeof result.words !== "string") return
    const question = previous?.kind === "assistant" && /[?？]/u.test(previous.text) ? previous.text : undefined
    if (!agreementQuote(result.words, text) && !agreementQuote(result.words, question)) return
    if (wish) {
      if (!("differs" in result)) return
      return result.differs === "yes" ? ({ verdict: "yes" } as const) : "no"
    }
    if (!("work_instruction" in result) || result.work_instruction !== "yes") return "no"
    if (
      !("limits_complete" in result) ||
      (result.limits_complete !== "yes" && result.limits_complete !== "none") ||
      ("missing" in result && !!result.missing)
    )
      return { verdict: "incomplete" } as const
    const matter = "matter" in result && typeof result.matter === "string" ? result.matter : undefined
    if (!matter) return { verdict: "no_target" } as const
    const named = new Set(matterWords(matter))
    const mentions = (turn: string) => matterWords(turn).some((word) => named.has(word))
    const namedMatter = mentions(text) || (previous && "text" in previous && mentions(previous.text))
    return { verdict: namedMatter ? "yes" : "no_target" } as const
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

export async function mentionsAgreement(entry: FactsQueueEntry, dir: string) {
  const { rows } = await readLedger(new GitMemoryRepo({ dir, agentId: entry.identity }))
  const meaningful = (word: string) => !functionWords.has(word) && !pointingWord.test(word)
  return entry.entries.some(
    (m) => m.kind === "user" && m.origin === "person" && mentionsLiveRule(m, rows, meaningful, Date.now()),
  )
}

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
