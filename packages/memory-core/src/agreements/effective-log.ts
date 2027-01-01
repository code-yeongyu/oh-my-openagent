import { compareOps, line, type Op, type RuleOp } from "./ops"
import { sameInstruction, sameProposal, speaker, type Proposal } from "./proposal"
import { currentHistory } from "./sightings"

export const cause = (id: string, key: string) => id + ":" + key
const token = ({ id, key }: { id: string; key: string }) => cause(id, key)

// Index the complete evidence before judging any instruction, including a late report.
export function effectiveLog(raw: readonly Op[]) {
  const unique = new Map(currentHistory(raw).map((o) => [line(o), o]))
  const history = [...unique.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, o]) => o)
  const groups = Map.groupBy(history, (o) => o.op)
  const entries = (...kinds: Op["op"][]) => kinds.flatMap((kind) => groups.get(kind) ?? [])
  const refusals = entries("refuse").filter((o) => o.op === "refuse")
  const answers = entries("answer").filter((o) => o.op === "answer")
  const barriers = refusals
    .flatMap((h) => {
      if (h.why !== "conflict" && h.why !== "no_target") return []
      const no = answers.filter((a) => a.result === "no" && a.id === h.id && a.speaker === speaker(h.text))
      const until = no.reduce((t, a) => Math.max(t, a.t), h.t)
      return until > h.t || h.why === "conflict" ? [{ ...h, until }] : []
    })
    .sort((a, b) => b.until - a.until || compareOps(b, a))
  const held = (p: Proposal) =>
    barriers.find(
      (h) =>
        speaker(h.text) === speaker(p.text) &&
        ((h.until > h.t && p.t < h.until && sameInstruction(h.text, p.text)) || sameProposal(h, p)),
    )
  const closed = new Set(
    refusals
      .filter((r) => barriers.some((h) => h.until > h.t && speaker(h.text) === speaker(r.text) && sameProposal(h, r)))
      .map((r) => r.id),
  )
  const hidden = new Set<string>()
  const roots = new Map<string, RuleOp>()
  if (!barriers.length) return { ops: history, held, closed, hidden, roots }

  const sources = entries("source").filter((o) => o.op === "source")
  const reports = Map.groupBy(
    sources.filter((s) => !s.event),
    token,
  )
  const decisions = entries("new", "again").filter(
    (o): o is Extract<RuleOp, { op: "new" | "again" }> => o.op === "new" || o.op === "again",
  )
  const excluded = decisions.filter((d) => {
    const evidence = reports.get(token(d))
    return evidence ? evidence.some((s) => held({ ...d, span: s.span })) : held(d)
  })
  const denied = new Set(excluded.map(token))
  const legacyLinks = new Set(excluded.flatMap((o) => [o.id + ":" + o.t, o.key]))
  const receipts = new Set<string>(),
    kept = new Set<string>()
  for (const s of sources) {
    const events = !s.event && denied.has(token(s)) ? receipts : kept
    for (const ev of s.receipts ?? []) events.add(ev)
  }
  // Preserve independent human ownership and later repeats of an excluded creation.
  const detached = new Set(excluded.filter((o) => o.op === "new").map((o) => o.id))
  const survivors = entries("add", "restore", "seen", "again").filter(
    (o) =>
      o.op === "add" ||
      o.op === "restore" ||
      (o.op === "seen" && o.by === "human") ||
      (o.op === "again" && !denied.has(token(o))),
  )
  for (const o of survivors) {
    if (!("id" in o) || !detached.has(o.id)) continue
    const first = roots.get(o.id)
    if (!first || compareOps(o, first) < 0) roots.set(o.id, o)
  }
  for (const id of detached) if (!roots.has(id)) hidden.add(id)
  const ops = history.filter((o) => {
    if (o.op === "used") return kept.has(o.ev) || !receipts.has(o.ev)
    if ((o.op === "retire" || o.op === "answer" || o.op === "evict") && o.cause) return !denied.has(o.cause)
    if (o.op === "retire" && o.to) return !legacyLinks.has(o.to + ":" + o.t)
    if (o.op === "answer" && o.result === "rule") return !legacyLinks.has(o.key)
    if (o.op === "seen") return !hidden.has(o.id)
    if (o.op === "new" || o.op === "again" || (o.op === "source" && !o.event)) return !denied.has(token(o))
    return true
  })
  return { ops, held, closed, hidden, roots }
}
