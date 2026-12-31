import { createHash, randomBytes } from "node:crypto"

type Words = { text: string; scope: "project" | "global" }
type Author = "human" | "agent"
type Snapshot = { keys: string[]; shown: number }
export type Operation = RuleOperation | { op: "used"; ev: string }
export type RuleOperation = { id: string; t: number; events?: readonly string[] } & (
  | ({ op: "add" | "restore" } & Words)
  | ({ op: "retire"; by: Author } & Words)
  | ({ op: "ack" | "drop" } & Snapshot)
  | ({ op: "new" | "again"; key: string } & Words)
  | { op: "breach"; key: string; base: number; text?: string }
  | { op: "source"; key: string; speaker: "person" | `person:${string}` }
  | { op: "propose"; key: string; reason: string }
  | { op: "evict"; keys: string[] }
  | { op: "refuse"; key: string; text: string }
  | ({ op: "seen"; by: Author; n: number; last?: string } & Words)
)
export type Request =
  | ({ op: "add"; clock: number; nonce?: string } & Words)
  | { op: "restore" | "retire" | "drop" | "ack"; clock: number; id: string }
  | ({ message: string; session?: string; sent?: number } & (
      | ({ op: "instruction" } & Words)
      | { op: "propose"; id: string; reason: string }
      | { op: "breach"; id: string; text?: string }
    ))
export type PictureRow = Words & { id: string; by: Author; n: number; since?: string; last?: string }
type Log = ReadonlySet<Operation>
type RecordSet = ReadonlySet<string>
export type Episode = { kind: "eviction" | "refusal" | "proposal" | "flag"; id: string; text: string; token: string }
export const normalize = (s: string) => s.trim().replace(/\s+/gu, " ").toLowerCase()
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 10)
const unique = (xs: string[]) => [...new Set(xs)].sort()
const day = (t: number) => new Date(t).toISOString().slice(0, 10)
const fields = {
  used: "op ev",
  source: "op t key id speaker",
  add: "op t id text scope",
  restore: "op t id text scope",
  retire: "op t id by text scope",
  drop: "op t id keys shown",
  ack: "op t id keys shown",
  evict: "op t id keys",
  new: "op t key id text scope events",
  again: "op t key id text scope events",
  breach: "op t key id text base events",
  propose: "op t key id reason events",
  refuse: "op t key id text",
  seen: "op t id by text scope n last",
}
// 3.5. Cap counts on read and write, keeping every breach key for future snapshots.
const count = (n: number) => Math.min(n, 1_000_000)
function canonical(o: RuleOperation): RuleOperation {
  if (o.op === "seen") return { ...o, n: count(o.n) }
  if ("shown" in o) return { ...o, shown: count(o.shown), keys: unique(o.keys) }
  return o.op === "evict" ? { ...o, keys: unique(o.keys) } : o
}
export function line(o: Operation) {
  return JSON.stringify(o.op === "used" ? o : canonical(o), fields[o.op].split(" ")) + "\n"
}
const named = (log: Log) => [...log].filter((o) => o.op !== "used" && o.op !== "source")
const cmp = (a: string, b: string) => (a > b ? 1 : a < b ? -1 : 0)
const compare = (a: RuleOperation, b: RuleOperation) => a.t - b.t || cmp(line(a), line(b))
const after = (a: RuleOperation, b?: RuleOperation) => !b || compare(a, b) > 0
const created = (o: RuleOperation) => o.op === "add" || o.op === "new" || o.op === "seen"
const snapshot = (ops: RuleOperation[]) => ({
  keys: unique(ops.flatMap((o) => (o.op === "breach" ? [o.key] : []))),
  seen: count(ops.reduce((n, o) => (o.op === "seen" ? Math.max(n, o.n) : n), 0)),
})

// 3.4-3.5. The register and the counts are independent, even after a drop.
function resolve(ops: RuleOperation[], threshold: number) {
  const birth = ops.find(created)
  if (!birth || !("scope" in birth)) return
  const p = ops.findLast(
    (o) => ["add", "restore", "retire", "drop"].includes(o.op) || (o.op === "seen" && o.by === "human"),
  )
  const again = ops.findLast((o) => o.op === "again")
  const overcome = again && after(again, p)
  const gone = p?.op === "drop" && !overcome
  const retired = p?.op === "retire" && !overcome
  const by: Author = p?.op === "retire" ? p.by : !p || p.op === "drop" ? "agent" : "human"
  const carried = p && "scope" in p ? p : birth
  const candidates = by === "agent" && !retired && !gone ? ops.filter((o) => after(o, p)) : []
  const words = candidates.findLast((o) => "scope" in o || (o.op === "breach" && o.text !== undefined))
  const location = candidates.findLast((o) => "scope" in o)
  const text = words && "text" in words ? (words.text ?? carried.text) : carried.text
  const scope = location && "scope" in location ? location.scope : carried.scope
  const { keys } = snapshot(ops)
  const evicts = ops.filter((o) => o.op === "evict")
  const voids = evicts.filter((e) => keys.some((k) => !e.keys.includes(k)))
  const eviction =
    by === "agent" && !gone && !retired
      ? evicts.findLast((e) => !voids.includes(e) && after(e, p) && after(e, again))
      : undefined
  const state = gone ? "gone" : retired ? "retired" : eviction ? "evicted" : "live"
  const resets = ops.filter((o): o is RuleOperation & Snapshot => o.op === "drop" || o.op === "ack")
  const cleared = new Set(resets.flatMap((o) => o.keys))
  const counting = keys.filter((k) => !cleared.has(k))
  const candidatesN = ops
    .filter((o) => o.op === "seen")
    .map((row) => {
      const reset = Math.max(0, ...resets.filter((o) => !row.last || day(o.t) >= row.last).map((o) => o.shown))
      const fresh = counting.filter((k) => ops.some((o) => o.op === "breach" && o.key === k && o.base >= row.n))
      return Math.max(0, row.n - reset) + fresh.length
    })
  const n = count(Math.max(counting.length, ...candidatesN))
  const residual = n - counting.length
  const last = ops
    .flatMap((o) =>
      o.op === "seen" ? (o.last ? [o.last] : []) : ["new", "again", "breach"].includes(o.op) ? [day(o.t)] : [],
    )
    .sort()
    .at(-1)
  const base = ops.findLast((o) => created(o) || o.op === "again" || o.op === "restore")
  const proposal = state === "live" ? ops.filter((o) => o.op === "propose").findLast((o) => after(o, base)) : undefined
  const flag = state === "live" && n >= threshold
  const episode = flag ? JSON.stringify([birth.id, resets.map(line).sort()]) : undefined
  return {
    id: birth.id,
    text,
    scope,
    by,
    state,
    decision: p,
    eviction,
    voids,
    counting,
    residual,
    n,
    last,
    since: day(birth.t),
    flag,
    episode,
    proposal,
  }
}

type Message = Extract<Request, { message: string }>
export const referenceFormat = {
  normalize,
  key: (m: Message, t: number) => JSON.stringify([m.message, t]),
  event: (id: string, m: Message) => JSON.stringify([m.session ?? "", m.message, id]),
  releasedId: (text: string) => hash(normalize(text)),
}

// Only representation choices cross the differential boundary.
export function reference({ normalize, key: messageKey, event, releasedId } = referenceFormat) {
  // 3.6 and 3.12. Only display and delivery combine ids.
  function calculate(log: Log, record: RecordSet = new Set(), threshold = 3) {
    const ops = [...new Map(named(log).map((o) => [line(o), canonical(o)])).values()].sort(compare)
    const histories = Map.groupBy(ops, (o) => o.id)
    const rules = Array.from(histories.values()).flatMap((history) => resolve(history, threshold) ?? [])
    const groups = Map.groupBy(
      rules.filter((r) => r.state !== "gone"),
      (r) => r.state + ":" + normalize(r.text),
    )
    const rows = Array.from(groups.values(), (group) => {
      const { id, by, state, text, scope } = group.sort(
        (a, b) => Number(b.by === "human") - Number(a.by === "human") || cmp(a.id, b.id),
      )[0]
      const since = group.map((r) => r.since).sort()[0]
      const last = group
        .flatMap((r) => (r.last ? [r.last] : []))
        .sort()
        .at(-1)
      return {
        id,
        by,
        state,
        text,
        scope,
        since,
        last,
        ids: group.map((r) => r.id).sort(),
        n: Math.max(...group.map((r) => r.n)),
        flag: group.some((r) => r.flag),
      }
    })
    const due: Episode[] = []
    function offer(kind: Episode["kind"], { id, text }: { id: string; text: string }, token: string) {
      if (!record.has(token)) due.push({ kind, id, text, token })
    }
    for (const r of rules) {
      if (r.eviction) offer("eviction", r, line(r.eviction))
      if (r.proposal) offer("proposal", r, line(r.proposal))
      if (r.episode) offer("flag", r, r.episode)
    }
    const admitted = new Set(ops.flatMap((o) => (o.op === "new" ? [o.id] : [])))
    const repeated = new Set(ops.flatMap((o) => (o.op === "again" ? [JSON.stringify([o.key, normalize(o.text)])] : [])))
    const open = ops
      .filter((o) => o.op === "refuse")
      .filter((o) => !admitted.has(o.id) && !repeated.has(JSON.stringify([o.key, normalize(o.text)])))
    const refused = [...new Map(open.map((o) => [o.id, o])).values()]
    for (const o of refused) offer("refusal", o, "refuse:" + o.id)
    const notices = Array.from(Map.groupBy(due, (n) => normalize(n.text)).values())
    return { rules, rows, refused, notices, markers: new Set(histories.keys()) }
  }

  // 3.8. Every recorded text belongs to the rule's history, even if it never became visible.
  function droppedAt(log: Log, text: string) {
    const ops = named(log)
    const drops = ops.filter((o) => o.op === "drop")
    if (!drops.length) return -Infinity
    const target = normalize(text)
    const ids = new Set(
      ops.flatMap((o) => ("text" in o && o.text !== undefined && normalize(o.text) === target ? [o.id] : [])),
    )
    const rules = new Set(ops.filter(created).map((o) => o.id))
    return Math.max(-Infinity, ...drops.filter((o) => rules.has(o.id) && ids.has(o.id)).map((o) => o.t))
  }

  // 3.7-3.8. Freeze the targets before previewing the whole admission.
  function admit(log: Log, request: Request, limit = 4): RuleOperation[] {
    const writes = decisions(log, request, limit)
    if (!("message" in request)) return writes
    const used = new Set([...log].flatMap((o) => (o.op === "used" ? [o.ev] : [])))
    const after = new Set([...log, ...writes])
    return writes.map((o) =>
      "key" in o && o.op !== "refuse"
        ? { ...o, events: releasedEvents(request, [o], after).filter((key) => !used.has(key)) }
        : o,
    )
  }
  function decisions(log: Log, request: Request, limit: number): RuleOperation[] {
    const ops = named(log)
    const { rules, rows } = calculate(log)
    const ids =
      "id" in request
        ? (rows.find((r) => r.ids.includes(request.id))?.ids ?? [])
        : rules
            .filter((r) => r.state !== "gone" && normalize(r.text) === normalize(request.text))
            .map((r) => r.id)
            .sort()
    const history = (id: string) => ops.filter((o) => o.id === id)
    if ("clock" in request) {
      const t = Math.max(request.clock, ...ops.map((o) => o.t + 1))
      if (request.op === "add" && !ids.length)
        return [
          {
            op: "add",
            t,
            id: request.nonce ?? randomBytes(5).toString("hex"),
            text: request.text,
            scope: request.scope,
          },
        ]
      return ids.map((id): RuleOperation => {
        const { op } = request
        if (op === "add") return { op: "restore", t, id, text: request.text, scope: request.scope }
        const rule = rules.find((r) => r.id === id)
        if (!rule) throw new Error("Missing target")
        const { by, text, scope } = rule
        if (op === "retire") return { op, t, id, by, text, scope }
        if (op === "restore") return { op, t, id, text, scope }
        const { keys, seen } = snapshot(history(id))
        const days = history(id).flatMap((o) => (o.op === "seen" && o.last ? [Date.parse(o.last)] : []))
        return { op, t: Math.max(t, ...days), id, keys, shown: Math.max(seen, rule.n) }
      })
    }
    const t = request.sent
    if (t === undefined) return []
    const key = messageKey(request, t)
    const migrated = (id: string) =>
      !ops.some((o) => o.events?.includes(event(id, request))) &&
      [...log].some((u) => u.op === "used" && u.ev === event(id, request))
    if (request.op !== "instruction") {
      if (ops.some((o) => o.op === request.op && o.key === key && ids.includes(o.id))) return []
      const writes: RuleOperation[] = []
      for (const id of ids) {
        if (migrated(id) || rules.some((r) => r.id === id && r.state === "retired")) continue
        writes.push(
          request.op === "breach"
            ? { op: "breach", t, key, id, text: request.text, base: snapshot(history(id)).seen }
            : { op: "propose", t, key, id, reason: request.reason },
        )
      }
      return writes
    }
    const { text, scope } = request
    if (ops.some((o) => (o.op === "new" || o.op === "again") && o.key === key && normalize(o.text) === normalize(text)))
      return []
    const op = ids.length ? "again" : "new"
    const fresh = hash(JSON.stringify([normalize(text), key]))
    if (op === "new" && t < droppedAt(log, text)) return []
    const targets = ids.length ? ids : [fresh]
    const writes = targets.filter((id) => !migrated(id)).map((id) => ({ op, t, key, id, text, scope }) as const)
    if (!writes.length) return []
    const live = calculate(new Set([...log, ...writes])).rows.filter((r) => r.state === "live")
    if (live.length <= Math.max(limit, rows.filter((r) => r.state === "live").length)) return writes
    const victim = live
      .filter(
        (r) =>
          r.by === "agent" &&
          !r.n &&
          r.ids.every((id) => !targets.includes(id) && !rules.find((rule) => rule.id === id)?.proposal),
      )
      .sort((a, b) => cmp(a.last ?? a.since, b.last ?? b.since) || cmp(a.id, b.id))[0]
    if (!victim) {
      if (history(fresh).some((o) => o.op === "refuse" && o.key === key)) return []
      return [{ op: "refuse", t, key, id: fresh, text }]
    }
    const evictions = victim.ids.map((id) => {
      const ops = history(id)
      return { op: "evict", id, t: Math.max(t, ...ops.map((o) => o.t + 1)), keys: snapshot(ops).keys } as const
    })
    return [...evictions, ...writes]
  }

  // 3.8-3.9. An opaque released key is separate from the new message key.
  function releasedEvents(m: Message, writes: RuleOperation[], log: Log) {
    const { rules } = calculate(log)
    return unique(
      writes.flatMap((o) => {
        if (!("key" in o) || o.op === "refuse") return []
        const text = rules.find((r) => r.id === o.id)?.text
        return [o.id, ...(text ? [releasedId(text)] : [])].map((id) => event(id, m))
      }),
    )
  }

  function takeOver(log: Log, rows: PictureRow[], markers: RecordSet, events: RecordSet = new Set()): Operation[] {
    const known = new Set([...log].flatMap((o) => (o.op === "used" ? [o.ev] : (o.events ?? []))))
    const used = [...events].filter((ev) => !known.has(ev)).map((ev) => ({ op: "used", ev }) as const)
    const seen = rows.flatMap(({ id, by, text, scope, n, since, last }): RuleOperation[] => {
      if (markers.has(id)) return []
      const t = since ? Date.parse(since) : 0
      const next = { op: "seen", t, id, by, text, scope, n: count(n), last } as const
      return named(log).some((o) => line(o) === line(next)) ? [] : [next]
    })
    return [...used, ...seen]
  }

  return { calculate, admit, releasedEvents, takeOver }
}

export const { calculate, admit, releasedEvents, takeOver } = reference()
