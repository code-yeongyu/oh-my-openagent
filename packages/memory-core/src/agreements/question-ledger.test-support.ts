import { admitAgreement, type AgreementCandidate, type AdmissionResult, type AdmissionContext } from "./admission"
import { effectiveLog, cause } from "./effective-log"
import { episodes } from "./episodes"
import { sameSpeaker, locateQuote, ruleFields } from "./admission-match"
import { encode, speakerId } from "./row-fields"
import { decideMessage } from "./decide"
import { messageKey } from "./ops"
import type { Projection } from "./project"
import { line, parseLog, type Op } from "./ops"
import { project } from "./project"
import { pickAgreementQuestions } from "./questions"
import { DEFAULT_AGREEMENTS_POLICY as policy } from "./types"

export type Historical = AgreementCandidate & { question?: string; decline?: boolean }
type Result = Omit<AdmissionResult, "outcome"> & {
  outcome: AdmissionResult["outcome"] | "superseded" | "declined" | "restated"
}

export const start = Date.UTC(2027, 0, 1)

export function history(maxItems = policy.maxItems) {
  const ops: Op[] = []
  const view = () => project(ops, { threshold: 3 })
  function save(messageId: string, t: number, fields: Partial<Historical>, now = t) {
    const result = historicalMessage(
      { action: "new", date: "2027-01-01", quote: messageId, source: { sessionId: "s", messageId }, ...fields },
      {
        ops,
        policy: { ...policy, maxItems },
        now,
        evidence: () => ({ origin: "person", text: messageId, sentAt: new Date(t).toISOString() }),
      },
    )
    ops.push(...result.ops)
    return result
  }
  function ask() {
    const batch = pickAgreementQuestions(ops, 3, start + 10)
    if (!batch) throw Error("Missing question")
    ops.push(...parseLog(line(batch.line)).ops)
  }
  return { ops, view, save, ask }
}

// Build histories that include answers, repetitions and retirements from older writers.
export function historicalMessage(candidate: Historical, context: AdmissionContext): Result {
  const { ops, policy, now = Date.now() } = context
  const view = project(ops, { threshold: 3 })
  const { source, replaces } = candidate
  const said = context.evidence(source.sessionId, source.messageId)
  const t = Date.parse(said?.sentAt ?? "")
  const place = locateQuote(candidate.quote, said?.text)
  if (!place) throw Error("Missing historical quote")
  const { quote, span } = place
  function save(): Result {
    if (!candidate.about || candidate.action !== "new" || candidate.conflictsWith)
      return admitAgreement(candidate, context)
    const fields = ruleFields(candidate, undefined)
    if (!fields) throw Error("Missing historical rule")
    const text = encode(fields)
    const key = messageKey(source.messageId, t)
    const stop = effectiveLog(ops).held({ key, t, text, span })
    if (stop)
      return stop.until > stop.t
        ? { outcome: "held_outdated", ops: [] }
        : { outcome: "held_conflict", ops: [], id: stop.id }
    const live = view.rows.find((r) => r.text === text)
    if (candidate.question && live && candidate.applies && candidate.applies !== live.scope)
      return { outcome: "repeated", ops: [], id: live.id }
    const old = replaces && view.rows.find((r) => r.id === replaces)
    const retired = old ? [{ op: "retire", t, id: old.id, by: "agent", text: old.text, scope: old.scope } as const] : []
    const d = decideMessage(
      [...ops, ...retired],
      {
        op: "instruction",
        source,
        sentAt: t,
        quote,
        span,
        speaker: "person",
        text,
        scope: candidate.applies ?? "project",
      },
      { threshold: 3, limit: policy.maxItems, now },
    )
    const first = d.ops[0]
    if (!first || !("id" in first)) return { outcome: "repeated", ops: [], id: live?.id }
    const id = first.id
    if (old)
      return {
        outcome: "superseded",
        id,
        ops: [...d.ops, ...retired.map((r) => ({ ...r, to: id, cause: cause(id, key) }))],
      }
    return {
      outcome: d.outcome === "refuse" ? "held_ledger_full" : d.outcome === "again" && live ? "restated" : "admitted",
      id,
      ops: d.ops,
    }
  }
  return candidate.question || candidate.decline
    ? answerQuestion(candidate, view, ops, now, undefined, t, quote, save)
    : save()
}
function answerQuestion(
  candidate: Historical,
  view: Projection,
  ops: readonly Op[],
  now: number,
  from: string | undefined,
  t: number,
  quote: string,
  admit: () => Result,
): Result {
  const id = candidate.question
  if (!id) return { outcome: "unknown_rule", ops: [] }
  const episode = episodes(view, now).find(
    (item) => item.kind === "refusal" && (item.key === id || item.rule.aliases?.includes(id)),
  )
  const held = episode?.kind === "refusal" ? episode.rule : undefined
  if (!held || (held.why !== "no_target" && held.why !== "conflict")) return { outcome: "unknown_rule", ops: [] }
  const asked = ops.some(
    (o) => o.op === "asked" && o.at !== undefined && o.at >= held.t && o.at < t && o.ids.includes(id),
  )
  if (!asked) return { outcome: "held_outdated", ops: [] }
  if (!sameSpeaker(held, from)) return { outcome: "held_other_speaker", ops: [] }
  const decline = candidate.decline || candidate.until === "task"
  const result: Result = decline ? { outcome: "declined", ops: [] } : admit()
  const key = messageKey(candidate.source.messageId, t)
  const saved =
    result.outcome === "repeated" &&
    ops.some((o) => (o.op === "new" || o.op === "again") && o.key === key && o.id === result.id)
  if (!decline && !saved && !result.ops.some((op) => op.op === "new" || op.op === "again")) return result
  const answer: Op = {
    op: "answer",
    t,
    id,
    key,
    speaker: from ? `person:${speakerId(from)}` : "person",
    quote,
    ...(!decline && result.id && { cause: cause(result.id, key) }),
    result: decline ? "no" : "rule",
  }
  return { ...result, ops: [...result.ops, answer] }
}
