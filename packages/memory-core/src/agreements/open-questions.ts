import { normalizeAgreementText } from "./format"
import type { Refusal } from "./project"
import { instruction, sameProposal, speaker } from "./proposal"
import { compareOps, type Op } from "./ops"

const words = (text: string) => instruction(text).words
const report = (o: { key: string; text: string }) => JSON.stringify([o.key, normalizeAgreementText(o.text)])

// A fork may phrase the same question differently. Keep the conflict recommendation
// and count reservations and answers under every id that was shown.
function questionsByMessage(refusals: Refusal[]) {
  const groups = new Map<Refusal, Refusal[]>()
  for (const entries of Map.groupBy(refusals, (op) => op.key).values()) {
    const heads: Refusal[] = []
    for (const op of entries.sort((a, b) => Number(b.why === "conflict") - Number(a.why === "conflict"))) {
      const ask = op.why && op.why !== "unknown_speaker"
      const head = ask && heads.find((h) => sameProposal(h, op, instruction(h.text), instruction(op.text)))
      if (head) groups.get(head)?.push(op)
      else {
        if (ask) heads.push(op)
        groups.set(op, [op])
      }
    }
  }
  return groups
}

export function openQuestions(ops: readonly Op[], closed: ReadonlySet<string>) {
  const refused = ops.filter((o) => o.op === "refuse").sort(compareOps)
  const latest = new Map(refused.map((o) => [o.id, o]))
  for (const o of refused) if (o.why === "conflict") latest.set(o.id, o)
  const admitted = new Set(closed)
  const repeated = new Set<string>()
  const retirements = new Map<string, number>()
  const numbered = new Set(
    ops.flatMap((op) => (op.op === "answer" && op.result === "rule" && op.cause ? [op.cause.split(":", 1)[0]] : [])),
  )
  const answered = new Map<string, number>()
  for (const op of ops) {
    if (op.op === "answer" && op.result === "rule") {
      const question = latest.get(op.id)
      if (question && op.t > question.t && op.speaker === speaker(question.text)) admitted.add(op.id)
    }
    if (op.op === "new") admitted.add(op.id)
    if (op.op === "again" || op.op === "new") repeated.add(report(op))
    if (op.op === "retire") {
      const key = op.id + speaker(op.text)
      retirements.set(key, Math.max(op.t, retirements.get(key) ?? -Infinity))
    }
    if (op.op === "add" && numbered.has(op.id)) continue
    if (op.op === "add" || op.op === "new" || op.op === "restore") {
      const key = words(op.text)
      answered.set(key, Math.max(op.t, answered.get(key) ?? -Infinity))
    }
  }
  const groups = questionsByMessage([...latest.values()])
  function resolved(o: Refusal) {
    if (admitted.has(o.id) || repeated.has(report(o))) return true
    return !!o.target && (retirements.get(o.target + speaker(o.text)) ?? -Infinity) >= o.t
  }
  return refused.flatMap((o) => {
    const group = groups.get(o)
    if (!group || group.some(resolved)) return []
    if (o.why && o.why !== "conflict" && group.some((q) => (answered.get(words(q.text)) ?? -Infinity) >= q.t)) return []
    return group.length === 1 ? [o] : [{ ...o, aliases: group.map((q) => q.id) }]
  })
}
