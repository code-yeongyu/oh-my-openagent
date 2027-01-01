import { instruction, sameInstruction, sameProposal, type Span } from "./proposal"
import { cause, effectiveLog } from "./effective-log"
import { sameSpeaker } from "./admission-match"
import { episodes } from "./episodes"
import type { AgreementCandidate, AdmissionResult } from "./admission"
import { compareOps, messageKey, messageRuleId, type HoldReason, type Op } from "./ops"
import { project, type Projection } from "./project"
import { speakerId, speakerName } from "./row-fields"

export function pickAgreementQuestions(ops: readonly Op[], threshold: number, now: number, sender?: { id: string }) {
  const day = localDay(now)
  const log = effectiveLog(ops)
  if (!log.ops.some((o) => o.op === "refuse" && o.quote)) return
  const days = new Map<string, Set<string>>()
  for (const line of log.ops) {
    if (line.op !== "asked") continue
    if (line.day === day) return
    for (const id of line.ids) {
      const seen = days.get(id) ?? new Set<string>()
      seen.add(line.day)
      days.set(id, seen)
    }
  }
  const from = sender && speakerName(sender)
  const questions = episodes(project(log, { threshold }), now)
    .flatMap((item) => (item.kind === "refusal" ? [item.rule] : []))
    .sort((a, b) => compareOps(b, a))
    .flatMap((rule) => {
      const { id, why, quote, t } = rule
      if (!quote || (why !== "conflict" && why !== "no_target")) return []
      const asked = new Set((rule.aliases ?? [id]).flatMap((alias) => [...(days.get(alias) ?? [])]))
      if (asked.size >= 2 || !sameSpeaker(rule, from)) return []
      const recommendation =
        why === "conflict" ? "replace the older rule with the newer one" : "keep it for that task only"
      return [{ id, day: localDay(t), quote, why, recommendation }]
    })
    .slice(0, 3)
  if (questions.length)
    return { questions, line: { op: "asked", at: now, day, ids: questions.map((q) => q.id) } as const }
}

function localDay(t: number) {
  const date = new Date(t)
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-")
}

function boundedQuote(quote: string) {
  return Array.from(quote).slice(0, 240).join("")
}

export function citations(quotes: readonly string[]) {
  const parts = [...new Set(quotes)].map((q) => Array.from(q))
  let left = 240 - (parts.length - 1)
  let remaining = parts.length
  for (const part of parts.toSorted((a, b) => a.length - b.length)) {
    const limit = Math.floor(left / remaining--)
    if (part.length > limit) part.splice(limit - 1, Infinity, "…")
    left -= part.length
  }
  return parts.map((p) => p.join("")).join(" ")
}

export function question(
  why: HoldReason,
  text: string,
  {
    messageId,
    t,
    quote,
    span,
    undated,
  }: { messageId: string; t: number; quote: string; span: Span; undated?: boolean },
  ops: readonly Op[],
  target?: string,
): AdmissionResult {
  const key = messageKey(messageId, t)
  // Undated reports have no stable clock or saved span. Match the instruction on retry.
  const id = messageRuleId(text, key)
  const asked = ops.find(
    (op) =>
      op.op === "refuse" &&
      op.why === why &&
      (undated
        ? JSON.parse(op.key)[0] === messageId && sameInstruction(instruction(op.text), instruction(text))
        : sameProposal(op, { id, key, t, text, span }, instruction(op.text), instruction(text))),
  )
  if (asked?.op === "refuse") return { outcome: `held_${why}`, ops: [], id: asked.id }
  const conflict = why === "conflict" && target && /^[a-f0-9]{10}$/.test(target)
  const evidence = why === "unknown_speaker" ? {} : { quote: boundedQuote(quote), span }
  const refusal: Op = { op: "refuse", t, key, id, text, why, ...(conflict && { target }), ...evidence }
  return { outcome: `held_${why}`, id, ops: [refusal] }
}

export function answerQuestion(
  candidate: AgreementCandidate,
  view: Projection,
  ops: readonly Op[],
  now: number,
  from: string | undefined,
  t: number,
  quote: string,
  admit: () => AdmissionResult,
): AdmissionResult {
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
  const result: AdmissionResult = decline ? { outcome: "declined", ops: [] } : admit()
  const key = messageKey(candidate.source.messageId, t)
  const saved =
    result.outcome === "repeated" &&
    ops.some((o) => (o.op === "new" || o.op === "again") && o.key === key && o.id === result.id)
  if (!saved && !["declined", "admitted", "restated", "superseded"].includes(result.outcome)) return result
  const answer: Op = {
    op: "answer",
    t,
    id,
    key,
    speaker: from ? `person:${speakerId(from)}` : "person",
    quote: boundedQuote(quote),
    ...(!decline && result.id && { cause: cause(result.id, key) }),
    result: decline ? "no" : "rule",
  }
  return { ...result, ops: [...result.ops, answer] }
}
