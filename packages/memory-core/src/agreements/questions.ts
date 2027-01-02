import { randomBytes } from "node:crypto"
import { plainText } from "../display-text"
import { normalizeAgreementText } from "./format"
import { DEFAULT_AGREEMENTS_POLICY } from "./types"
import type { Decision } from "./decide"
import { instruction, sameInstruction, sameProposal, type Span } from "./proposal"
import { cause, effectiveLog } from "./effective-log"
import { sameSpeaker } from "./admission-match"
import { episodes } from "./episodes"
import type { AdmissionResult } from "./admission"
import { compareOps, messageKey, messageRuleId, type HoldReason, type Op } from "./ops"
import { project, type Projection } from "./project"
import { speakerName, speakerId, decode, encode, canonicalInput, ended } from "./row-fields"

export function pickAgreementQuestions(ops: readonly Op[], threshold: number, now: number, sender?: { id: string }) {
  const day = localDay(now)
  const log = effectiveLog(ops)
  if (!log.ops.some((o) => o.op === "refuse" && o.quote)) return
  const days = new Map<string, Set<string>>()
  for (const line of log.ops) {
    if (line.op !== "asked") continue
    if (line.day === day || (line.at !== undefined && now - line.at < 20 * 3_600_000)) return
    for (const id of line.ids) {
      const seen = days.get(id) ?? new Set<string>()
      seen.add(line.day)
      days.set(id, seen)
    }
  }
  const questions = agreementQuestions(project(log, { threshold }), now, sender)
    .sort((a, b) => compareOps(b, a))
    .flatMap((rule) => {
      const { id, why, quote, t } = rule
      if (t > now || !quote || !why || why === "unknown_speaker") return []
      const asked = new Set((rule.aliases ?? [id]).flatMap((alias) => [...(days.get(alias) ?? [])]))
      if (asked.size >= 2) return []
      return [{ id, day: localDay(t), quote, why, target: rule.target }]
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

export function agreementQuestions(view: Projection, now: number, sender?: { id: string }) {
  const from = sender && speakerName(sender)
  return episodes(view, now).flatMap((item) =>
    item.kind === "refusal" && item.rule.why && sameSpeaker(item.rule, from) ? [item.rule] : [],
  )
}

export function answerAgreementQuestion(
  ops: readonly Op[],
  id: string,
  text: string | undefined,
  sent: number,
  now: number,
  sender?: { id: string },
): Decision {
  const view = project(ops, { threshold: DEFAULT_AGREEMENTS_POLICY.needsHumanThreshold })
  const question = agreementQuestions(view, now, sender).find((q) => q.id === id || q.aliases?.includes(id))
  const asked = ops.some(
    (o) =>
      o.op === "asked" && o.ids.includes(id) && o.at !== undefined && o.at < sent && question && o.at >= question.t,
  )
  if (!question?.quote || question.why === "unknown_speaker" || !asked)
    throw Error("No open question shown to you with that number.")
  const from = decode(question.text).from
  const answer: Extract<Op, { op: "answer" }> = {
    op: "answer",
    t: sent,
    id,
    speaker: from ? `person:${speakerId(from)}` : "person",
    key: question.key,
    quote: "/agreements drop question " + id,
    result: "no",
  }
  if (text === undefined) return { outcome: "answer", ops: [answer] }

  if (/^<.*>$/su.test(text.trim())) throw Error(answerInstruction(/\p{Script=Hangul}/u.test(text)))
  const fields = decode(canonicalInput(text))
  if (fields.from) throw Error("Leave out who said it.")
  const rule = encode({ ...fields, from })
  const key = normalizeAgreementText(rule)
  if (
    ended({ text: rule }, now) ||
    view.drops.has(key) ||
    [...view.rules.values()].some((r) => normalizeAgreementText(r.text, r.literal) === key)
  )
    throw Error("That rule already exists or ended. Review /agreements before changing it.")
  const ruleId = randomBytes(5).toString("hex")
  const answerKey = messageKey("answer " + id, sent)
  return {
    outcome: "add",
    ops: [
      { op: "add", id: ruleId, scope: "project", t: sent, text: rule },
      {
        ...answer,
        result: "rule",
        key: answerKey,
        cause: cause(ruleId, answerKey),
        quote: boundedQuote(plainText("/agreements answer " + id + " " + text)),
      },
    ],
  }
}

export function answerInstruction(korean: boolean) {
  return korean
    ? "꺾쇠와 그 안의 문구를 지우고 새 프로젝트 규칙 전체를 적어 주세요."
    : "Replace the angle brackets and their contents with your complete project rule."
}
