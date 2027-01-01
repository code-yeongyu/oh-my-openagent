import { normalizeAgreementText } from "./format"
import { decode, speakerId } from "./row-fields"
import { compareOps, type Op } from "./ops"
import type { Refusal } from "./project"

/** An answer may add the missing subject, so only the words and whose rule it is count. */
function questionWords(row: string): string {
  const { text, from } = decode(row)
  return JSON.stringify([normalizeAgreementText(text, true), from && speakerId(from)])
}

export function openQuestions(ops: readonly Op[]) {
  const refused = new Map<string, Refusal>()
  const admitted = new Set<string>()
  const repeated = new Set<string>()
  const closed = new Map<string, number>()
  for (const op of ops) {
    if (op.op === "answer") {
      const key = JSON.stringify([op.id, op.speaker])
      closed.set(key, Math.max(op.t, closed.get(key) ?? -Infinity))
      continue
    }
    if (op.op === "asked" || op.op === "used" || op.op === "source") continue
    if (op.op === "refuse") {
      const prior = refused.get(op.id)
      if (!prior || compareOps(op, prior) > 0) refused.set(op.id, op)
    }
    if (op.op === "new") admitted.add(op.id)
    if (op.op === "again") repeated.add(JSON.stringify([op.key, normalizeAgreementText(op.text)]))
  }
  const retirements = new Map<string, number>()
  const answered = new Map<string, number>()
  for (const op of ops) {
    if (op.op !== "add" && op.op !== "new" && op.op !== "restore" && op.op !== "retire") continue
    if (op.op === "retire") {
      const { from } = decode(op.text)
      const key = JSON.stringify([op.id, from && speakerId(from)])
      retirements.set(key, Math.max(op.t, retirements.get(key) ?? -Infinity))
    }
    const words = questionWords(op.text)
    answered.set(words, Math.max(op.t, answered.get(words) ?? -Infinity))
  }
  return [...refused.values()]
    .filter((op) => {
      const { from } = decode(op.text)
      if (op.target && (retirements.get(JSON.stringify([op.target, from && speakerId(from)])) ?? -Infinity) >= op.t)
        return false
      const key = JSON.stringify([op.id, from ? "person:" + speakerId(from) : "person"])
      return (closed.get(key) ?? -Infinity) <= op.t
    })
    .filter((op) => !admitted.has(op.id) && !repeated.has(JSON.stringify([op.key, normalizeAgreementText(op.text)])))
    .filter((op) => !op.why || (answered.get(questionWords(op.text)) ?? -Infinity) < op.t)
    .sort(compareOps)
}
