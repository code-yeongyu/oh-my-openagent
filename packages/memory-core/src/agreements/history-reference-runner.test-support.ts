import { isDeepStrictEqual } from "node:util"
import {
  admit,
  calculate,
  line,
  normalize,
  releasedEvents,
  takeOver,
  type Operation,
  type PictureRow,
  type RuleOperation,
  type Request,
} from "./history-reference.test-support"

export type Step =
  { sync: string } | { device: string; action: Request | "read" | { events: string[]; rows?: PictureRow[] } }
export type Scenario = { label: string; limit: number; threshold: number; steps: Step[] }
type View = ReturnType<typeof calculate>
type Failure = Scenario & { property: number; issue: string; sentence: string; detail: unknown }
type Report = {
  failures: Failure[]
  histories: number
  steps: number
  orders: number
  syncs: number
  replays: number
  reads: number
  voidChecks: number
  pictureChecks: number
}
const message = (r: Request) => ("message" in r ? JSON.stringify([r.message, r.sent]) : undefined)
const merge = (...logs: Set<Operation>[]) => new Set(logs.flatMap((log) => [...log]))
const visible = ({ rules, rows, refused }: View) => ({ rules, rows, refused })
const sorted = (keys: string[]) => [...new Set(keys)].sort()
const day = 86_400_000

function* permutations<T>(items: T[]): Generator<T[]> {
  if (items.length < 2) yield items
  else
    for (const [index, item] of items.entries()) {
      for (const rest of permutations(items.filter((_, i) => i !== index))) yield [item, ...rest]
    }
}

export function randomHistory(seed: number, model = { calculate, admit }): Scenario {
  let value = Math.imul(seed, 0x9e3779b1)
  function pick(n: number) {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0
    return Math.floor((value / 2 ** 32) * n)
  }
  const count = 2 + (seed % 2),
    limit = 1 + pick(3),
    threshold = 1 + pick(3)
  const names = "abc".slice(0, count),
    logs = Array.from(names, () => new Set<Operation>())
  const offsets = Array.from(names, () => pick(day + 1))
  const prior: Request[] = [],
    steps: Step[] = []
  function sync(i: number, j: number) {
    steps.push({ sync: names[i] + names[j] })
    logs[i] = merge(logs[i], logs[j])
    logs[j] = new Set(logs[i])
  }
  for (let index = 0; index < 15; index++) {
    const i = pick(count),
      device = names[i],
      which = pick(12)
    if (which === 0) {
      sync(i, (i + 1) % count)
      continue
    }
    if (which === 1) {
      steps.push({ device, action: "read" })
      continue
    }
    const clock = day + offsets[i] + index * 1000,
      sent = pick(10) ? clock : undefined,
      message = "m" + index
    const rules = model.calculate(logs[i]).rows,
      target = rules[pick(rules.length)]
    const text = "rule " + pick(3),
      scope = pick(2) ? "global" : "project"
    let action: Request
    if (which === 2 && prior.length) action = prior[pick(prior.length)]
    else if (which === 3) action = { op: "add", text, scope, clock, nonce: index.toString(16).padStart(10, "0") }
    else if (which === 4 || !target) action = { op: "instruction", text, scope, message, sent }
    else if (which < 8) action = { op: "breach", message, sent, id: target.id, text: pick(3) ? undefined : text }
    else if (which === 8) action = { op: "propose", message, sent, id: target.id, reason: text }
    else action = { op: (["ack", "drop", "restore", "retire"] as const)[pick(4)], clock, id: target.id }
    const writes = model.admit(logs[i], action, limit)
    if ("message" in action && writes.length) prior.push(action)
    for (const o of writes) logs[i].add(o)
    steps.push({ device, action })
  }
  sync(0, 1)
  if (count === 3) {
    sync(1, 2)
    sync(2, 0)
  }
  for (const device of names) steps.push({ device, action: "read" })
  return { label: "seed " + seed, steps, limit, threshold }
}

function emptyReport(): Report {
  return {
    failures: [],
    histories: 0,
    steps: 0,
    orders: 0,
    syncs: 0,
    replays: 0,
    reads: 0,
    voidChecks: 0,
    pictureChecks: 0,
  }
}

export function explore(first: number, count: number) {
  const report = emptyReport()
  for (const scenario of cases()) verify(scenario, report, true)
  for (let i = 0; i < count; i++) verify(randomHistory(first + i), report, false)
  report.failures.sort((a, b) => a.steps.length - b.steps.length || a.property - b.property)
  return report
}

export function runSweep() {
  const first = Number(process.env.FIRST_SEED ?? 1),
    count = Number(process.env.COUNT ?? 300)
  if (!Number.isSafeInteger(first) || first < 0 || !Number.isSafeInteger(count) || count < 1 || first + count > 2 ** 32)
    throw new RangeError("Invalid seed range")
  const { failures, ...stats } = explore(first, count)
  for (const f of failures) console.log(JSON.stringify(f))
  const groups = Array.from(
    Map.groupBy(failures, (f) => f.issue),
    ([issue, rows]) => ({ issue, count: rows.length, shortest: shrink(rows[0]) }),
  )
  const paragraphs = Array.from(
    Map.groupBy(failures, (f) => f.sentence.split(" ")[0]),
    ([paragraph, rows]) => ({ paragraph, count: rows.length, shortest: rows[0] }),
  )
  const affected = new Set(failures.map((f) => f.label)).size
  if (failures.length) process.exitCode = 1
  console.log(
    JSON.stringify({ first, count, ...stats, affected, counterexamples: failures.length, paragraphs, groups }),
  )
}

// Keep each original failing prefix in the stream. Minimize the witness for each summary entry.
function shrink(failure: Failure) {
  let best = failure
  for (let i = 0; i < best.steps.length;) {
    const steps = best.steps.filter((_, j) => j !== i)
    const trial = emptyReport()
    verify({ ...best, steps }, trial, false)
    const reduced = trial.failures.find((f) => f.issue === failure.issue)
    if (reduced) {
      best = reduced
      i = 0
    } else i++
  }
  return best
}

if (import.meta.main) runSweep()

type Device = { log: Set<Operation>; events: Set<string>; record: Set<string>; told: Set<string> }
type Fail = (property: number, issue: string, sentence: string, detail: unknown) => void

function verify(scenario: Scenario, report: Report, enumerate: boolean) {
  const { steps, threshold, limit } = scenario
  const devices = new Map<string, Device>()
  function device(name: string): Device {
    const d = devices.get(name) ?? {
      log: new Set<Operation>(),
      events: new Set<string>(),
      record: new Set<string>(),
      told: new Set<string>(),
    }
    devices.set(name, d)
    return d
  }
  const reported = new Set<string>()
  const ordered = new Set<string>()
  report.histories++
  for (const [index, step] of steps.entries()) {
    report.steps++
    const fail: Fail = (property, issue, sentence, detail) => {
      if (reported.has(issue)) return
      reported.add(issue)
      report.failures.push({ ...scenario, steps: steps.slice(0, index + 1), property, issue, sentence, detail })
    }
    const d = device("sync" in step ? step.sync[0] : step.device)
    const prior = calculate(d.log, d.record, threshold)
    const incoming = [...prior.rules].flatMap((r) => r.voids)
    if ("sync" in step) {
      const other = device(step.sync[1])
      incoming.push(...calculate(other.log).rules.flatMap((r) => r.voids))
      const left = merge(d.log, other.log)
      other.log = merge(other.log, d.log)
      d.log = left
      d.events = new Set([...d.events, ...other.events])
      other.events = new Set(d.events)
      report.syncs++
      if (
        !isDeepStrictEqual(
          visible(calculate(left, d.record, threshold)),
          visible(calculate(other.log, other.record, threshold)),
        ) ||
        !isDeepStrictEqual(calculate(left, d.record, threshold), calculate(other.log, d.record, threshold))
      )
        fail(2, "different views", "3.4 What holds for an id; 3.6 showing.", step.sync)
    } else if (step.action !== "read" && "events" in step.action) {
      d.events = new Set(step.action.events)
      for (const o of takeOver(d.log, step.action.rows ?? [], prior.markers, d.events)) d.log.add(o)
    } else if (step.action !== "read") {
      const action = step.action
      const writes = admit(d.log, action, limit)
      const key = message(action)
      if (key && "message" in action) {
        const targets = "id" in action ? prior.rows.find((row) => row.ids.includes(action.id))?.ids : undefined
        const repeated = [...d.log].some((o) => {
          if (!("key" in o) || o.key !== key) return false
          if (action.op === "instruction")
            return (o.op === "new" || o.op === "again") && normalize(o.text) === normalize(action.text)
          return o.op === action.op && targets?.includes(o.id)
        })
        if (repeated) {
          report.replays++
          if (writes.length) fail(3, "repeated message", "3.8 A repetition writes nothing.", writes)
        }
      }
      if (action.op === "drop") {
        const ids = prior.rows.find((r) => r.ids.includes(action.id))?.ids ?? []
        if (
          !isDeepStrictEqual(
            ids,
            writes.filter((o) => o.op === "drop").map((o) => o.id),
          )
        )
          fail(4, "partial drop", "3.6 one operation for EACH id behind the row.", ids)
      }
      for (const o of writes) {
        if (o.op === "ack" || o.op === "drop" || o.op === "evict") {
          const keys = sorted([...d.log].flatMap((b) => (b.op === "breach" && b.id === o.id ? [b.key] : [])))
          if (o.op === "evict") {
            const t = Math.max(
              "sent" in action ? (action.sent ?? 0) : 0,
              ...[...d.log].flatMap((p) => (p.op !== "used" && p.id === o.id ? [p.t + 1] : [])),
            )
            if (o.t !== t)
              fail(8, "eviction time", "3.3 Evict takes the maximum of sent and highest t of its id plus one.", o)
          }
          const maxSeen = Math.max(0, ...[...d.log].flatMap((p) => (p.op === "seen" && p.id === o.id ? [p.n] : [])))
          const displayed = prior.rules.find((r) => r.id === o.id)?.n ?? 0
          if (o.op !== "evict" && o.shown !== Math.min(1_000_000, Math.max(maxSeen, displayed)))
            fail(6, "wrong clear", "H3c A clear covers the whole displayed and imported totals.", o)
          if (!isDeepStrictEqual(keys, o.keys))
            fail(6, "wrong snapshot", "3.3 keys = the breach keys of this id that the writer saw.", o)
        }
        d.log.add(o)
      }
      if ("message" in action) for (const token of releasedEvents(action, writes, d.log)) d.events.add(token)
    }

    audit(d, step, threshold, incoming, ordered, enumerate, report, fail)
  }
}

function audit(
  d: Device,
  step: Step,
  threshold: number,
  incoming: RuleOperation[],
  ordered: Set<string>,
  enumerate: boolean,
  report: Report,
  fail: Fail,
) {
  const view = calculate(d.log, d.record, threshold)
  const all = [...d.log],
    items = all.filter((o) => o.op !== "used")
  const signature = JSON.stringify(all.map(line).sort())
  if (!ordered.has(signature)) {
    ordered.add(signature)
    const orders =
      enumerate && all.length <= 4 ? permutations(all) : [all.toReversed(), [...all.slice(1), ...all.slice(0, 1)]]
    for (const order of orders) {
      report.orders++
      if (!isDeepStrictEqual(view, calculate(new Set(order), d.record, threshold)))
        fail(1, "order sensitive", "3.2 time, then the line by code units.", order)
    }
  }
  const voided = new Set(view.rules.flatMap((r) => r.voids.map(line)))
  for (const e of incoming) {
    report.voidChecks++
    if (!voided.has(line(e))) fail(8, "void reversed", "3.4 An evict is VOID for good.", e)
  }
  const required = new Set<string>()
  for (const [id, history] of Map.groupBy(items, (o) => o.id)) {
    const r = view.rules.find((r) => r.id === id)
    if (
      history.some(
        (o) =>
          o.op === "refuse" &&
          !items.some(
            (m) =>
              (m.op === "new" && m.id === id) ||
              (m.op === "again" && m.key === o.key && normalize(m.text) === normalize(o.text)),
          ),
      )
    )
      required.add("refuse:" + id)
    if (!r) {
      if (history.some((o) => ["add", "seen", "new"].includes(o.op)))
        fail(5, "missing id", "3.4 One register per id.", id)
      continue
    }
    const later = (a: RuleOperation, b: RuleOperation) => a.t > b.t || (a.t === b.t && line(a) > line(b))
    const decisions = history.filter(
      (o) => ["add", "restore", "drop", "retire"].includes(o.op) || (o.op === "seen" && o.by === "human"),
    )
    for (const p of decisions) {
      if (decisions.some((o) => later(o, p))) continue
      if (
        p.op === "drop" &&
        !history.some((o) => o.op === "again" && later(o, p)) &&
        (r.state !== "gone" || view.rows.some((row) => row.ids.includes(id)))
      )
        fail(4, "dropped id returned", "3.4 P is drop: GONE unless a later again.", id)
      if (
        p.op !== "drop" &&
        p.op !== "retire" &&
        (r.state !== "live" || r.by !== "human" || !view.rows.some((row) => row.ids.includes(id)))
      )
        fail(5, "human disappeared", "3.4 P is add, restore or seen by human: LIVE, by human.", id)
    }
    const hits = sorted(history.flatMap((o) => (o.op === "breach" ? [o.key] : [])))
    const counting = hits.filter((k) => !history.some((o) => (o.op === "ack" || o.op === "drop") && o.keys.includes(k)))
    let expectedCount = counting.length
    for (const row of history) {
      if (row.op !== "seen") continue
      const clear = Math.max(
        0,
        ...history.flatMap((o) => ("shown" in o && (!row.last || Date.parse(row.last) <= o.t) ? [o.shown] : [])),
      )
      const extra = counting.filter((key) =>
        history.some((o) => o.op === "breach" && o.key === key && o.base >= row.n),
      ).length
      expectedCount = Math.max(
        expectedCount,
        Math.min(1_000_000, Math.max(0, Math.min(row.n, 1_000_000) - clear) + extra),
      )
    }
    if (!isDeepStrictEqual(counting, r.counting) || r.n !== expectedCount)
      fail(6, "per-id count", "3.5 keys that no ack and no drop of the id names.", r)
    const valid: RuleOperation[] = []
    for (const e of history) {
      if (e.op !== "evict") continue
      const invalid = hits.some((k) => !e.keys.includes(k))
      if (invalid !== voided.has(line(e))) fail(8, "wrong void", "3.4 A breach whose key it doesn't name.", e)
      if (!invalid && !decisions.some((o) => later(o, e)) && !history.some((o) => o.op === "again" && later(o, e)))
        valid.push(e)
    }
    const latest = decisions.find((o) => !decisions.some((p) => later(p, o)))
    const agent =
      !latest ||
      ((latest.op === "drop" || (latest.op === "retire" && latest.by === "agent")) &&
        history.some((o) => o.op === "again" && later(o, latest)))
    const cause = agent ? valid.find((e) => !valid.some((o) => later(o, e))) : undefined
    if (cause) required.add(line(cause))
    if (!isDeepStrictEqual(cause, r.eviction) || (r.state === "evicted") !== Boolean(cause))
      fail(8, "eviction cause", "3.4 The latest such evict is the cause.", { cause, r })
    if (
      latest?.op === "retire" &&
      latest.by === "human" &&
      history.some((o) => o.op === "again" && later(o, latest)) &&
      (r.state !== "live" || r.by !== "human" || r.text !== latest.text || r.scope !== latest.scope)
    )
      fail(5, "lost retired human rule", "3.4 Carried by human: a person's rule with the carried words.", r)
    const proposals = history.filter((o) => o.op === "propose")
    for (const p of proposals)
      if (
        r.state === "live" &&
        !history.some((o) => ["propose", "new", "again", "add", "restore", "seen"].includes(o.op) && later(o, p))
      )
        required.add(line(p))
    if (r.state === "live" && expectedCount >= threshold) {
      const resets = sorted(history.filter((o) => o.op === "ack" || o.op === "drop").map(line))
      required.add(JSON.stringify([id, resets]))
    }
  }
  const wanted = [...required].filter((t) => !d.told.has(t)).sort()
  const due = view.notices
    .flat()
    .map((n) => n.token)
    .sort()
  const names = view.notices.map((group) => normalize(group[0].text))
  if (
    !isDeepStrictEqual(wanted, due) ||
    new Set(names).size !== names.length ||
    view.notices.some((g, i) => g.some((n) => normalize(n.text) !== names[i]))
  )
    fail(7, "notice delivery", "3.12 once per device, same wording told together.", { wanted, due })
  if ("action" in step && step.action === "read") {
    report.reads++
    d.record = new Set([...d.record, ...due])
    for (const token of wanted) d.told.add(token)
    if (calculate(d.log, d.record, threshold).notices.length)
      fail(7, "repeat notice", "3.12 one atomic union per delivery.", due)
  }
  const picture = view.rows.filter((row) => row.state === "live")
  if (picture.some((o) => !view.markers.has(o.id))) fail(9, "missing marker", "H1 Every drawn row is marked.", items)
  if (d.log.size) {
    const markers = view.markers
    report.pictureChecks++
    const original = new Set(all.map(line))
    const extra = takeOver(new Set(), picture, markers).filter((o) => !original.has(line(o)))
    if (extra.length)
      fail(
        9,
        "picture admitted a new operation",
        "3.1 Equal lines are one operation. 3.9 Markers prevent takeover.",
        extra,
      )
  }
}

function* cases(): Generator<Scenario> {
  const at = (device: string, action: Request | "read"): Step => ({ device, action })
  const sync = (pair = "ab"): Step => ({ sync: pair })
  const instruct = (text: string, message: string, sent: number): Request => ({
    op: "instruction",
    text,
    message,
    sent,
    scope: "project",
  })
  const add = (text: string, nonce: string, clock = 2): Request => ({ op: "add", text, nonce, clock, scope: "global" })
  const x = instruct("x", "x", 1),
    y = instruct("y", "y", 5),
    z = instruct("z", "z", 2)
  const id = admit(new Set(), x)[0].id
  const other = "0123456789"
  const person = add("x", other)
  const hit: Request = { op: "breach", message: "hit", sent: 4, id }
  const proposal: Request = { op: "propose", id, message: "p", sent: 5, reason: "done" }
  function example(label: string, ...steps: Step[]): Scenario {
    return { label, limit: 1, threshold: 1, steps }
  }
  yield example("migration without rows", { device: "a", action: { events: ["old"] } }, sync())
  const old: PictureRow = { id, text: "x", scope: "project", by: "agent", n: 2 }
  yield example(
    "3.5 count ceiling",
    { device: "a", action: { events: [], rows: [{ ...old, n: 1_000_001 }] } },
    at("a", hit),
    sync(),
    at("b", { op: "ack", id, clock: 5 }),
    sync(),
  )
  yield example(
    "staggered migrations",
    { device: "a", action: { events: ["legacy"], rows: [old] } },
    at("a", "read"),
    at("a", { op: "ack", id, clock: 2 }),
    { device: "b", action: { events: [], rows: [{ ...old, n: 3 }] } },
    at("b", hit),
    sync("bc"),
    sync("ca"),
    at("a", "read"),
    sync("ab"),
    at("b", "read"),
  )
  yield example("extra victim", at("a", y), at("b", x), at("b", y), sync())
  yield example("same device new then again", at("a", x), at("a", x), sync())
  yield example("refusal then offline admission", at("a", person), at("a", y), at("b", y), sync())
  yield example("offline refusal after admission", at("a", y), at("b", person), at("b", y), sync())
  yield example("first delivery elsewhere", at("a", x), at("b", x), sync())
  yield example(
    "retry after refusal",
    at("a", person),
    at("a", y),
    at("a", { op: "drop", id: other, clock: 6 }),
    at("a", y),
    sync(),
  )
  yield example("two victims", at("a", x), at("a", y), at("b", z), at("b", y), sync(), at("a", "read"))
  yield example("same message meets a human rule", at("a", x), at("b", person), at("b", x), sync())
  yield example("same day new targets", at("a", x), at("b", instruct("x", "other", 3)), sync(), at("a", x))
  yield example("refusal after an again", at("a", add("y", "h")), at("a", y), at("b", person), at("b", y), sync())
  yield example("late proposal", at("a", x), at("a", proposal), at("b", add("x", other, 6)), sync(), at("a", proposal))
  yield example(
    "eviction hidden by retirement",
    at("a", x),
    sync(),
    at("a", { op: "retire", id, clock: 3 }),
    at("a", y),
    at("b", y),
  )
  yield example("new target after sync", at("a", x), at("b", person), sync(), at("a", x))
  yield example(
    "same message revives another id",
    at("a", instruct("x", "x", 8)),
    at("b", person),
    at("b", { op: "retire", id: other, clock: 3 }),
    sync(),
    at("a", instruct("x", "x", 8)),
  )
  yield example(
    "staggered flag episodes",
    at("a", x),
    sync(),
    at("a", hit),
    at("a", "read"),
    at("b", { op: "ack", id, clock: 2 }),
    sync("bc"),
    sync("ca"),
    at("a", "read"),
    sync("ab"),
    at("b", "read"),
  )
  yield example(
    "permanent void",
    at("a", x),
    at("a", y),
    at("a", "read"),
    at("a", hit),
    at("a", { op: "ack", id, clock: 6 }),
    sync(),
    sync("bc"),
    at("c", { op: "drop", id, clock: 7 }),
    sync("ca"),
  )
  for (const action of [hit, proposal]) {
    yield example(
      "new row member " + action.op,
      at("a", x),
      at("a", action),
      at("b", person),
      sync(),
      at("a", action),
      at("a", "read"),
    )
    yield example(
      "expanded then dropped " + action.op,
      at("a", x),
      at("b", person),
      sync(),
      at("a", action),
      at("b", { op: "drop", id, clock: 4 }),
      sync(),
      at("a", action),
    )
  }
  // Both signs of a full day of skew, and exact ties.
  for (const skew of [-day, 0, day])
    for (const third of [false, true]) {
      const branch = (clock: number): Request[] => [
        hit,
        { op: "ack", clock, id },
        { op: "drop", clock, id },
        { op: "retire", clock, id },
        { op: "restore", clock, id },
        y,
        instruct("x", "again", day + 5),
        proposal,
      ]
      for (const left of branch(day + 5))
        for (const right of branch(day + 5 + skew)) {
          const steps = [at("a", x), sync(), at("a", left), at("b", right)]
          if (third) steps.push(sync("bc"), at("c", hit), sync("ca"), sync("ab"))
          else steps.push(sync())
          steps.push(at("a", "read"), at("b", "read"), at("a", "read"))
          yield example("fork " + [left.op, right.op, skew, third ? 3 : 2].join("/"), ...steps)
        }
    }
}
