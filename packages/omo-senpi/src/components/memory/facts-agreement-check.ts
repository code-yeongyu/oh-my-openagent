import {
  extractAgreement,
  decode,
  mentionsLiveRule,
  meaningfulAgreementWord,
  agreementModelText,
  agreementDisplayText,
  projectAgreements,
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
import { queueWish, wishMarker } from "./wish-notice"
import { confirmationPrompt } from "./facts-agreement-prompts"
import { canonicalCall } from "./facts-record-tool"

export async function checkAgreements(
  raw: string,
  payload: FactsPayload,
  capacity: AgreementCapacity | undefined,
  ask: (prompt: string, systemPrompt: string) => Promise<string | undefined>,
  notices?: string,
) {
  if (
    Buffer.byteLength(raw) > AGREEMENT_RECORD_BYTES ||
    raw.split("\n").filter((line) => line.trim()).length > AGREEMENT_RECORD_LIMIT
  )
    throw Error("Agreement proposals exceed the extraction limits")
  let unanswered = false
  const wishes = new Map<TranscriptEntry, string[]>()
  const checks: Record<string, AgreementCheck> = {}
  const ops = [...(capacity?.ops ?? [])]
  const policy = capacity?.policy ?? DEFAULT_AGREEMENTS_POLICY
  const records = parseAgreementProposalsJsonl(raw, payload, () => {})
  nextRecord: for (const record of records) {
    const { candidate, evidence } = record
    const independent: string[] = []
    const context = { ops, policy, evidence, picture: capacity?.picture, independent }
    let decision = extractAgreement(candidate, context)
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
      while (true) {
        const { touched, general } = decision
        let existing = touched ? payload.agreements?.find((row) => row.id === touched) : undefined
        if (!existing && general) {
          const { id, scope, by, n, status } = general.row
          existing = { id, scope, by, text: agreementModelText(general.row), n, status }
        }
        const response = await ask(
          JSON.stringify({ previous, cited, proposal, existing }, null, 2),
          confirmationPrompt(!!touched),
        )
        const check = confirmation(response, cited.text, previous, !!touched)
        if (!check) unanswered = true
        if (general && check === "no") {
          independent.push(general.key)
          decision = extractAgreement(candidate, context)
          if (decision.touched || needsAgreementCheck(decision)) continue
          break
        }
        if (!check || check === "no") continue nextRecord
        if (touched && "words" in check) {
          const row = projectAgreements(ops, { threshold: policy.needsHumanThreshold }).rules.get(touched)
          const shown = row ? agreementDisplayText(row) : (existing?.text ?? "")
          const item = wishMarker(record, touched, row?.literal ? shown : decode(shown).text)
          if (notices && item) await queueWish(notices, item)
          const words = agreementQuote(check.words, cited.text) ?? agreementQuote(candidate.quote, cited.text)
          if (words) wishes.set(cited, [...(wishes.get(cited) ?? []), words])
        }
        answer = touched ? { verdict: "wish", target: touched } : check.verdict
        break
      }
      if (independent.length) answer = { ...(typeof answer === "string" ? { verdict: answer } : answer), independent }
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
      return result.differs === "yes" ? ({ verdict: "yes", words: result.words } as const) : "no"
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

export async function mentionsAgreement(entry: FactsQueueEntry, dir: string) {
  const { rows } = await readLedger(new GitMemoryRepo({ dir, agentId: entry.identity }))
  return entry.entries.some((m) => m.kind === "user" && m.origin === "person" && mentionsLiveRule(m, rows, Date.now()))
}

function contentWords(text: string) {
  const words =
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  return words.filter(meaningfulAgreementWord)
}
function matterWords(text: string): string[] {
  return contentWords(text).map((word) => word.match(/^[가-힣]{2}|^\p{L}{4}/u)?.[0] ?? word)
}

export function noteEvidence(
  people: readonly (TranscriptEntry & { text: string })[],
  wishes: ReadonlyMap<TranscriptEntry, readonly string[]>,
  notes: readonly { text: string }[],
) {
  const excluded = new Set<string>()
  // An unrelated task beside a wish is not evidence for a note from another turn.
  const subjects = new Set(
    wishes.size ? notes.flatMap(({ text }) => contentWords(text).filter((word) => word.length > 1)) : [],
  )
  const remaining = new Set<string>()
  const untouched = people.some((row) => !wishes.has(row))
  const turns = people.flatMap((row) => {
    const quotes = wishes.get(row)
    if (!quotes) {
      if (wishes.size) for (const word of contentWords(row.text)) remaining.add(word)
      return [row.text]
    }
    const text = row.text.normalize("NFKC").replace(/\s+/gu, " ").trim()
    const spans = quotes.flatMap((quote) => {
      const spans: [number, number][] = []
      for (let i = text.indexOf(quote); i >= 0; i = text.indexOf(quote, i + 1)) {
        const stop = i + quote.length
        const tail = /[.!?。！？]$/u.test(quote)
          ? ""
          : (text.slice(stop).match(/^[^.!?。！？]*[.!?。！？]?/u)?.[0] ?? "")
        spans.push([i, stop + tail.length])
        for (const word of contentWords(quote + tail)) excluded.add(word)
      }
      return spans
    })
    const parts: string[] = []
    let end = 0
    for (const [start, stop] of spans.sort(([a], [b]) => a - b)) {
      if (start > end) parts.push(text.slice(end, start).trim())
      end = Math.max(end, stop)
    }
    parts.push(text.slice(end).trim())
    for (const word of contentWords(parts.join(" "))) remaining.add(word)
    return parts.filter((part) =>
      untouched ? contentWords(part).some((word) => subjects.has(word)) : /[\p{L}\p{N}]/u.test(part),
    )
  })
  return {
    turns,
    untouched,
    eligible({ text }: { text: string }) {
      if (!wishes.size) return true
      const words = [...new Set(contentWords(text))]
      const overlap = (source: Set<string>) => words.filter((word) => source.has(word)).length
      return overlap(remaining) > overlap(excluded)
    },
  }
}
