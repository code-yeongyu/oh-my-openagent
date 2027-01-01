import { normalizeAgreementText } from "./format"
import { decode, speakerId } from "./row-fields"
import { compareOps, type Op } from "./ops"
import type { Refusal } from "./project"

export function speakerOf(key: string, from?: string) {
  return JSON.stringify([key, from ? "person:" + speakerId(from) : "person"])
}

function answers(ops: readonly Op[], onlyNo = false) {
  const closed = new Map<string, number>()
  for (const op of ops) {
    if (op.op !== "answer" || (onlyNo && op.result !== "no")) continue
    const key = JSON.stringify([op.id, op.speaker])
    closed.set(key, Math.max(op.t, closed.get(key) ?? -Infinity))
  }
  return closed
}

export function declinedMessages(ops: readonly Op[]) {
  const closed = answers(ops, true)
  const keys = new Set<string>()
  if (!closed.size) return keys
  for (const op of ops) {
    if (op.op !== "refuse") continue
    const { from } = decode(op.text)
    if ((closed.get(speakerOf(op.id, from)) ?? -Infinity) > op.t) keys.add(speakerOf(op.key, from))
  }
  return keys
}

// A disconnected device can have saved the refused message, including a linked retirement.
export function withoutDeclined(ops: readonly Op[]): readonly Op[] {
  const keys = declinedMessages(ops)
  if (!keys.size) return ops
  const blocked = new Set<string>()
  const missing = new Set<string>()
  const kept = ops.filter((op) => {
    if (op.op !== "new" && op.op !== "again") return true
    if (!keys.has(speakerOf(op.key, decode(op.text).from))) return true
    if (op.op === "new") missing.add(op.id)
    blocked.add(JSON.stringify([op.id, op.t]))
    return false
  })
  // A later instruction can be the first surviving evidence for this ID.
  const first = new Map<string, Extract<Op, { op: "new" | "again" }>>()
  for (const op of kept) {
    if (op.op !== "again" || !missing.has(op.id)) continue
    const prior = first.get(op.id)
    if (!prior || compareOps(op, prior) < 0) first.set(op.id, op)
  }
  return kept.flatMap((op): Op[] => {
    if (op.op === "retire" && op.to && blocked.has(JSON.stringify([op.to, op.t]))) return []
    if (op.op === "seen" && op.by === "agent" && missing.has(op.id)) return []
    if (op.op === "again" && first.get(op.id) === op) return [{ ...op, op: "new" }]
    return [op]
  })
}

function questionWords(row: string) {
  const { text, from } = decode(row)
  return speakerOf(normalizeAgreementText(text, true), from)
}

export function openQuestions(ops: readonly Op[]) {
  const refused = new Map<string, Refusal>()
  const admitted = new Set<string>()
  const repeated = new Set<string>()
  const closed = answers(ops)
  const retirements = new Map<string, number>()
  const answered = new Map<string, number>()
  for (const op of ops) {
    if (op.op === "refuse") {
      const prior = refused.get(op.id)
      if (!prior || compareOps(op, prior) > 0) refused.set(op.id, op)
    }
    if (op.op === "new") admitted.add(op.id)
    if (op.op === "again") repeated.add(JSON.stringify([op.key, normalizeAgreementText(op.text)]))
    if (op.op === "retire") {
      const key = speakerOf(op.id, decode(op.text).from)
      retirements.set(key, Math.max(op.t, retirements.get(key) ?? -Infinity))
    }
    if (op.op === "add" || op.op === "new" || op.op === "restore") {
      const words = questionWords(op.text)
      answered.set(words, Math.max(op.t, answered.get(words) ?? -Infinity))
    }
  }
  return [...refused.values()]
    .filter((op) => {
      const { from } = decode(op.text)
      if (op.target && (retirements.get(speakerOf(op.target, from)) ?? -Infinity) >= op.t) return false
      return (closed.get(speakerOf(op.id, from)) ?? -Infinity) <= op.t
    })
    .filter((op) => !admitted.has(op.id) && !repeated.has(JSON.stringify([op.key, normalizeAgreementText(op.text)])))
    .filter((op) => !op.why || op.why === "conflict" || (answered.get(questionWords(op.text)) ?? -Infinity) < op.t)
    .sort(compareOps)
}
