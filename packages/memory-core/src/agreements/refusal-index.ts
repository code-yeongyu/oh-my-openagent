import { compareOps, type RuleOp } from "./ops"
import { instruction, sameInstruction, sameProposal, type Proposal } from "./proposal"

type Refusal = Extract<RuleOp, { op: "refuse" }>
type Answer = Extract<RuleOp, { op: "answer" }>
type Barrier = Refusal & { until: number }

const precedence = (a: Barrier, b: Barrier) => b.until - a.until || compareOps(b, a)

export function indexRefusals(refusals: readonly Refusal[], answers: readonly Answer[]) {
  const cache = new Map<string, ReturnType<typeof instruction>>()
  function read({ text }: Proposal) {
    const saved = cache.get(text)
    if (saved) return saved
    const value = instruction(text)
    cache.set(text, value)
    return value
  }

  const latest = new Map<string, number>()
  for (const reply of answers) {
    if (reply.result !== "no") continue
    const key = reply.id + ":" + reply.speaker
    latest.set(key, Math.max(latest.get(key) ?? -Infinity, reply.t))
  }
  const barriers: Barrier[] = []
  for (const h of refusals) {
    if (h.why !== "conflict" && h.why !== "no_target") continue
    const until = Math.max(h.t, latest.get(h.id + ":" + read(h).who) ?? h.t)
    if (until > h.t || h.why === "conflict") barriers.push({ ...h, until })
  }
  barriers.sort(precedence)
  const byMessage = Map.groupBy(barriers, (h) => h.key)
  const declines = barriers.filter((h) => h.until > h.t)
  const byWords = Map.groupBy(declines, (h) => read(h).words)
  const messageMatch = (p: Proposal, onlyNo = false) =>
    byMessage.get(p.key)?.find((h) => (!onlyNo || h.until > h.t) && sameProposal(h, p, read(h), read(p)))

  // Preserve the original priority even when the two indexes find different refusals.
  function held(p: Proposal) {
    const message = messageMatch(p)
    if (!byWords.size) return message
    const value = read(p)
    const cutoff = byWords.get(value.words)?.find((h) => p.t < h.until && sameInstruction(read(h), value))
    if (!message || !cutoff) return message ?? cutoff
    return precedence(message, cutoff) <= 0 ? message : cutoff
  }
  const closed = new Set(refusals.filter((h) => messageMatch(h, true)).map((h) => h.id))
  return { held, closed, active: barriers.length > 0 }
}
