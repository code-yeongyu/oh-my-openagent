import { messageRuleId, compareOps, type Op, type RuleOp } from "./ops"
import { decode, speakerId } from "./row-fields"
import { currentHistory } from "./sightings"

type Span = readonly [number, number]
type Proposal = { key: string; text: string; id?: string; span?: Span }
export const speaker = (text: string) => {
  const { from } = decode(text)
  return from ? "person:" + speakerId(from) : "person"
}
const words = (text: string) => decode(text).text.trim().replace(/\s+/gu, " ").toLowerCase()
export const cause = (id: string, key: string) => id + ":" + key

function same(a: Proposal, b: Proposal) {
  if (speaker(a.text) !== speaker(b.text)) return false
  return (
    a.id === b.id ||
    a.id === messageRuleId(b.text, b.key) ||
    words(a.text) === words(b.text) ||
    !a.span ||
    !b.span ||
    (a.span[0] < b.span[1] && b.span[0] < a.span[1])
  )
}

// The append-only evidence remains intact. Every decision reads this interpretation of it.
export function effectiveLog(raw: readonly Op[]) {
  const history = currentHistory(raw)
  const holds = history.filter((o) => o.op === "refuse")
  const answers = history.filter((o) => o.op === "answer")
  const closed = new Set<string>()
  const barriers = holds
    .flatMap((h) => {
      if (h.why !== "conflict" && h.why !== "no_target") return []
      let no = -Infinity
      for (const a of answers) {
        if (a.result !== "no" || a.id !== h.id || a.t <= h.t || a.speaker !== speaker(h.text)) continue
        no = Math.max(no, a.t)
      }
      return no > h.t || h.why === "conflict" ? [{ ...h, until: Math.max(h.t, no) }] : []
    })
    .sort((a, b) => b.until - a.until || compareOps(b, a))
  type Block = Proposal & { id: string; t: number; until: number }
  const messages = new Map<string, Block[]>()
  const held = (p: Proposal) => messages.get(p.key)?.find((h) => same(h, p))
  const hidden = new Set<string>()
  const roots = new Map<string, RuleOp>()
  if (!barriers.length) return { ops: history, held, closed, hidden, roots }

  const removed = new Set<string>()
  const legacy = new Set<string>()
  const cutoffs = new Map<string, number>()
  const sources = history.filter((o) => o.op === "source")
  const instructions = sources.filter((s) => !s.event)
  const reports = Map.groupBy(instructions, (s) => cause(s.id, s.key))
  const decisions = history.filter((o) => o.op === "new" || o.op === "again")
  const byMessage = Map.groupBy(decisions, (o) => o.key)
  const repeats = Map.groupBy(
    decisions.filter((o) => o.op === "again"),
    (o) => o.id,
  )
  // Follow a suppressed creation to its earlier repeats. Each repeat may also have
  // been recorded as a new rule elsewhere or be submitted again after this join.
  const pending: Block[] = [...barriers]
  for (const block of pending) {
    const group = messages.get(block.key) ?? []
    group.push(block)
    messages.set(block.key, group)
    for (const op of byMessage.get(block.key) ?? []) {
      const token = cause(op.id, op.key)
      if (removed.has(token)) continue
      const evidence = reports.get(token)
      if (!(evidence ? evidence.some((s) => same(block, { ...op, span: s.span })) : same(block, op))) continue
      removed.add(token)
      legacy.add(op.id + ":" + op.t)
      legacy.add(op.key)
      if (op.op !== "new") continue
      cutoffs.set(op.id, block.until)
      for (const again of repeats.get(op.id) ?? []) {
        if (again.t > block.until) continue
        const quotes = reports.get(cause(again.id, again.key)) ?? [undefined]
        for (const source of quotes) pending.push({ ...again, span: source?.span, until: block.until })
      }
    }
  }
  for (const h of holds) if ((held(h)?.until ?? h.t) > h.t) closed.add(h.id)
  if (!removed.size) return { ops: history, held, closed, hidden, roots }
  // A surviving decision starts the row without changing the action it performed.
  for (const op of history) {
    if (op.op !== "again" && op.op !== "restore" && op.op !== "add" && !(op.op === "seen" && op.by === "human"))
      continue
    const cutoff = cutoffs.get(op.id)
    if (cutoff === undefined || op.t <= cutoff) continue
    if (op.op === "again" && removed.has(cause(op.id, op.key))) continue
    const prior = roots.get(op.id)
    if (!prior || compareOps(op, prior) < 0) roots.set(op.id, op)
  }
  for (const id of cutoffs.keys()) if (!roots.has(id)) hidden.add(id)
  const receipts = new Set<string>()
  const kept = new Set<string>()
  for (const s of sources) {
    const events = !s.event && removed.has(cause(s.id, s.key)) ? receipts : kept
    for (const ev of s.receipts ?? []) events.add(ev)
  }
  const ops = history.filter((op) => {
    if (op.op === "used") return kept.has(op.ev) || !receipts.has(op.ev)
    if ((op.op === "retire" || op.op === "answer" || op.op === "evict") && op.cause) return !removed.has(op.cause)
    if (op.op === "retire" && op.to) return !legacy.has(op.to + ":" + op.t)
    if (op.op === "answer" && op.result === "rule") return !legacy.has(op.key)
    if (op.op === "seen") return !hidden.has(op.id)
    if (op.op === "new" || op.op === "again" || (op.op === "source" && !op.event))
      return !removed.has(cause(op.id, op.key))
    return true
  })
  return { ops, held, closed, hidden, roots }
}
