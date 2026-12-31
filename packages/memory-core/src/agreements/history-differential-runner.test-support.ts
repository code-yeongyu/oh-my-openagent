import { isDeepStrictEqual } from "node:util"
import {
  loadAdapter,
  representations,
  type Adapter,
  type Picture,
  type Rule,
} from "./history-differential-adapter.test-support"
import { randomHistory, type Scenario, type Step } from "./history-reference-runner.test-support"
import {
  line,
  reference,
  type Episode,
  type Operation,
  type PictureRow,
  type Request,
} from "./history-reference.test-support"

type Model = ReturnType<typeof reference>
type Device = {
  // Expected state is never reconstructed from the two implementation files.
  log: Set<Operation>
  picture: Picture
  told: Set<string>
  bytes: string
  markdown: string
  delivered: Set<string>
}
type Transfer = { sync: string; shuffle: number }
type Action = Exclude<Step, { sync: string }> | Transfer
type History = Omit<Scenario, "steps"> & { steps: Action[] }
type Difference = {
  index: number
  device: string
  phase: string
  paragraph: string
  field: string
  expected: unknown
  actual: unknown
}
type Failure = History & { seed: number; difference: Difference }

// Short forks make rare conflicts reachable even in the committed seed range.
function fork(seed: number, model: Model): Action[] {
  const a = (action: Request): Action => ({ device: "a", action })
  const b = (action: Request): Action => ({ device: "b", action })
  const sync = { sync: "ab", shuffle: seed }
  const x = { op: "instruction", message: "x", sent: 1, text: "X", scope: "project" } as const
  const y = { ...x, message: "y", sent: 3, text: "Y" }
  const id = model.admit(new Set(), x)[0].id
  const add = { op: "add", clock: 1, text: "X", scope: "project", nonce: "deadbeef01" } as const
  const breach = { op: "breach", id, message: "hit", sent: 3 } as const
  const ack = { op: "ack", id, clock: 5 } as const
  switch (seed % 100) {
    case 1:
      return [a(x), a({ ...x, message: "again", sent: 2, scope: "global" })]
    case 2:
      return [a(x), a(y), a(breach)]
    case 3:
      return [a(x), sync, a(ack), b(breach), sync]
    case 4:
      return [a(add), a(y), a({ ...x, message: y.message, sent: y.sent })]
    case 5:
      return [a(add), a({ ...x, sent: 2 })]
    case 6:
      return [a(x), b({ ...x, message: "second" }), sync, a(y)]
    case 7:
      return [a(x), a(x)]
    case 8:
      return [b(x), sync]
    case 9:
      return [a(x), a(breach), a(ack), a({ ...breach, message: "next", sent: 6 })]
    case 10:
      return [a(x), sync, a({ op: "drop", id, clock: 2 }), b({ op: "restore", id, clock: 3 }), sync]
    default:
      return []
  }
}

function generate(seed: number, model: Model, api: Adapter): History {
  const scenario = randomHistory(seed, model)
  const steps = seed % 100 <= 10 && seed % 100 > 0 ? fork(seed, model) : []
  if (steps.length) {
    scenario.limit = seed % 100 === 6 ? 2 : 1
    scenario.threshold = 1
  } else if (seed % 5 === 0) {
    const legacy = {
      id: "0123456789",
      text: "legacy",
      scope: "project",
      by: "agent",
      n: 2,
      since: "1970-01-01",
    } as const
    const msg = { op: "breach", id: legacy.id, message: "legacy", session: "s", sent: 1 } as const
    steps.push(
      { device: "a", action: { rows: [legacy], events: [api.format.event(legacy.id, msg)] } },
      { device: "a", action: msg },
    )
  }
  if (!steps.length && seed % 4 === 0) {
    const text = "shared"
    const a = { op: "add", clock: 10, scope: "global", text, nonce: "aaaa000001" } as const
    const b = { ...a, nonce: "bbbb000002" }
    const msg = { message: "shared", sent: 20, id: a.nonce }
    const action =
      seed % 8 === 0 ? ({ ...msg, op: "breach" } as const) : ({ ...msg, op: "propose", reason: "done" } as const)
    steps.push(
      { device: "a", action: a },
      { device: "a", action },
      { device: "b", action: b },
      { sync: "ab", shuffle: seed },
      { device: "b", action: { ...action, id: b.nonce } },
    )
  }
  let repeated = false
  for (const [i, step] of scenario.steps.entries()) {
    if ("sync" in step) {
      steps.push({ ...step, shuffle: Math.imul(seed + 1, 2654435761) ^ i })
      continue
    }
    steps.push(step)
    if (!repeated && step.action !== "read" && "message" in step.action && step.action.sent !== undefined) {
      steps.push(step)
      repeated = true
    }
  }
  return { ...scenario, steps }
}

// The two receivers see the same union with independent physical order and duplicates.
function mergeLog(left: string, right: string, seed: number) {
  const lines = [...new Set((left + right).split("\n").filter(Boolean))]
  let state = seed
  function pick(n: number) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * n)
  }
  if (lines.length) lines.push(lines[pick(lines.length)])
  for (let i = lines.length - 1; i > 0; i--) {
    const j = pick(i + 1)
    const swap = lines[i]
    lines[i] = lines[j]
    lines[j] = swap
  }
  return lines.map((s) => s + "\n").join("")
}

const unique = (xs: string[]) => [...new Set(xs)].sort()
const byId = <T extends { id: string }>(items: T[]) =>
  items.toSorted((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
function rule(r: Rule) {
  const { id, text, by, scope, state, eviction, n, since, last, flag, proposal } = r
  return {
    id,
    state,
    text: state === "gone" ? undefined : text,
    by,
    scope: state === "gone" ? undefined : scope,
    eviction,
    n,
    since,
    last,
    flag,
    proposal,
  }
}
function row(r: PictureRow): PictureRow {
  const { id, by, text, scope, n, since, last } = r
  return { id, by, text, scope, n, since, last }
}
function notices(groups: Episode[][]) {
  return groups
    .map((group) => group.map(({ kind, id, text, token }) => JSON.stringify([kind, id, text, token])).sort())
    .sort()
}
const emptyPicture = (): Picture => ({ rows: [], events: [], markers: [] })

export function compareHistory(api: Adapter, model: Model, history: History): Difference | undefined {
  const { threshold, limit } = history
  const devices = new Map<string, Device>()
  function device(id: string): Device {
    const d = devices.get(id) ?? {
      log: new Set<Operation>(),
      picture: emptyPicture(),
      told: new Set<string>(),
      bytes: "",
      markdown: "",
      delivered: new Set<string>(),
    }
    devices.set(id, d)
    return d
  }
  let index = 0,
    current = "",
    phase = "",
    paragraph = "3.1"
  let mismatch: Difference | undefined
  function check(section: string, field: string, expected: unknown, actual: unknown) {
    if (!isDeepStrictEqual(expected, actual)) {
      mismatch = { index, device: current, phase, paragraph: section, field, expected, actual }
      throw new Error(field)
    }
  }
  // 3.5. Check raw values before the reference line encoder caps them.
  function checkCounts(ops: Operation[]) {
    for (const o of ops) {
      const n = o.op === "seen" ? o.n : "shown" in o ? o.shown : o.op === "breach" ? o.base : 0
      if (n > 1_000_000) check("3.5", "operation count", 1_000_000, n)
    }
  }
  function parse(d: Device) {
    paragraph = "3.1"
    const { ops, bad } = api.parseLog(d.bytes)
    check(paragraph, "bad lines", [], bad)
    checkCounts(ops)
    check(paragraph, "log operations", unique([...d.log].map(line)), unique(ops.map(line)))
    return ops
  }
  function append(d: Device, want: Operation[], got: Operation[], section: string) {
    checkCounts(got)
    if (want.length === got.length) {
      const identities = (ops: Operation[]) => ops.map((o) => (o.op === "used" ? o.ev : o.op + ":" + o.id)).sort()
      if (isDeepStrictEqual(identities(want), identities(got))) {
        const times = (ops: Operation[]) => ops.flatMap((o) => (o.op === "used" ? [] : [o.id + ":" + o.t])).sort()
        check(
          want.some((o) => o.op === "evict" || o.op === "seen") ? "3.3" : "3.2",
          "operation times",
          times(want),
          times(got),
        )
        section = "3.3"
      }
    }
    check(section, "operations written", want.map(line).sort(), got.map(line).sort())
    for (const o of want) d.log.add(o)
    for (const o of got) {
      paragraph = "3.1"
      const canonical = line(o)
      const bytes = api.line(o)
      check(paragraph, "line", canonical, bytes)
      d.bytes += bytes
    }
  }
  function takeover(d: Device) {
    const { rows, markers, events } = d.picture
    const ops = parse(d)
    paragraph = "3.9"
    const want = model.takeOver(d.log, rows, new Set(markers), new Set(events))
    const got = api.takeOver(d.markdown, ops)
    append(d, want, got, [...want, ...got].some((o) => o.op === "used") ? "3.8" : "3.9")
  }
  function inspect(d: Device, read = false, events: string[] = []) {
    const expected = model.calculate(d.log, d.told, threshold)
    const ops = parse(d)
    paragraph = "3.4"
    const projection = api.project(ops, { threshold })
    const rules = byId(projection.rules.map(rule))
    const want = byId(expected.rules.map(rule))
    check(
      "3.4",
      "rule ids",
      want.map((r) => r.id),
      rules.map((r) => r.id),
    )
    for (const [i, r] of want.entries()) {
      for (const key of Object.keys(r) as (keyof Rule)[]) {
        const section = ["n", "flag", "last", "since", "proposal"].includes(key) ? "3.5" : "3.4"
        check(section, "rule." + key, { id: r.id, value: r[key] }, { id: r.id, value: rules[i][key] })
      }
    }
    for (const [state, field] of [
      ["live", "rows"],
      ["retired", "retired"],
      ["evicted", "evicted"],
    ] as const) {
      const rows = expected.rows.filter((r) => r.state === state)
      check("3.6", field, byId(rows), byId(projection[field]))
    }
    check("3.12", "refused", byId(expected.refused), byId(projection.refused))
    paragraph = "3.12"
    const groups = api.notices(projection.native, d.delivered)
    check(paragraph, "notices", notices(expected.notices), notices(groups))
    if (read) {
      for (const e of expected.notices.flat()) d.told.add(e.token)
      for (const e of groups.flat()) d.delivered.add(e.token)
    }
    paragraph = "3.10"
    const missing = d.picture.rows.filter(
      (r) => !expected.rules.some((rule) => rule.id === r.id) && d.picture.markers.includes(r.id),
    )
    d.picture.rows = [...expected.rules.filter((r) => r.state === "live").map(row), ...missing]
    d.picture.markers = unique(d.picture.rows.map((r) => r.id))
    d.picture.events = unique([
      ...d.picture.events,
      ...[...d.log].flatMap((o) => (o.op === "used" ? [o.ev] : (o.events ?? []))),
    ])
    d.markdown = api.draw(d.markdown, ops, events, threshold)
    const picture = api.readPicture(d.markdown)
    check("3.10", "picture rows", byId(d.picture.rows), byId(picture.rows.map(row)))
    check(
      "3.5",
      "picture flags",
      d.picture.rows
        .filter((r) => r.n >= threshold)
        .map((r) => r.id)
        .sort(),
      picture.flags,
    )
    check("3.1", "marked ids", d.picture.markers, unique(picture.markers))
    check("3.9", "EVENT", d.picture.events, unique(picture.events))
  }
  function receive(receiver: string, remote: Device, first: "picture" | "log", shuffle: number) {
    current = receiver
    const d = device(receiver)
    for (const part of [first, first === "log" ? "picture" : "log"]) {
      phase = part === first ? part + " first" : part + " second"
      if (part === "log") {
        d.log = new Set([...d.log, ...remote.log])
        d.bytes = mergeLog(d.bytes, remote.bytes, shuffle)
      } else {
        const p = remote.picture
        d.picture.markers = unique([...d.picture.markers, ...p.markers])
        d.picture.events = unique([...d.picture.events, ...p.events])
        d.picture.rows = [...new Map([...d.picture.rows, ...p.rows].map((r) => [r.id, r])).values()]
        d.markdown = api.unionPictures([d.markdown, remote.markdown]) ?? ""
      }
      takeover(d)
      inspect(d)
    }
  }

  try {
    for (const step of history.steps) {
      if ("sync" in step) {
        const [a, b] = step.sync
        const before = structuredClone(device(a))
        receive(a, device(b), "picture", step.shuffle)
        receive(b, before, "log", ~step.shuffle)
      } else {
        current = step.device
        const d = device(current)
        const action = step.action
        let receipts: string[] = []
        phase = action === "read" ? "read" : "events" in action ? "migration" : action.op
        if (action !== "read" && "events" in action) {
          paragraph = "3.9"
          d.picture = { rows: action.rows ?? [], markers: [], events: unique(action.events) }
          d.markdown = api.pictureLines(structuredClone(d.picture))
        }
        takeover(d)
        if (action !== "read" && "op" in action) {
          const want = model.admit(d.log, action, limit)
          const ops = parse(d)
          if ("clock" in action) {
            paragraph = "3.7"
            const got = api.decideCommand(ops, { ...action }, action.clock)
            append(d, want, got, paragraph)
          } else {
            paragraph = "3.8"
            const got = api.decideMessage(ops, { ...action }, { threshold, limit }, d.markdown)
            append(d, want, got.ops, paragraph)
            paragraph = "3.9"
            const events = model.releasedEvents(action, want, d.log)
            check(paragraph, "written EVENT", events, unique(got.events))
            d.picture.events = unique([...d.picture.events, ...events])
            receipts = got.events
          }
        }
        inspect(d, action === "read", receipts)
      }
      index++
    }
  } catch (error) {
    return (
      mismatch ?? {
        index,
        device: current,
        phase,
        paragraph,
        field: "exception",
        expected: "successful calculation",
        actual: String(error),
      }
    )
  }
}

function shrink(api: Adapter, model: Model, history: History, difference: Difference) {
  let steps = history.steps.slice(0, difference.index + 1)
  for (let i = 0; i < steps.length;) {
    const trial = steps.filter((_, j) => j !== i)
    const next = compareHistory(api, model, { ...history, steps: trial })
    if (
      next &&
      next.paragraph === difference.paragraph &&
      next.field === difference.field &&
      next.phase === difference.phase &&
      (next.field !== "exception" || next.actual === difference.actual)
    ) {
      difference = next
      steps = trial.slice(0, next.index + 1)
      i = 0
    } else i++
  }
  return { ...history, steps, difference }
}

export function sweep(api: Adapter, first: number, count: number, report: (failure: Failure) => void) {
  if (!Number.isSafeInteger(first) || first < 0 || !Number.isSafeInteger(count) || count < 1 || first + count > 2 ** 32)
    throw new RangeError("Invalid seed range")
  const model = reference(api.format)
  const groups = new Map<string, { count: number; shortest: Failure }>()
  let failed = 0
  for (let seed = first; seed < first + count; seed++) {
    const history = generate(seed, model, api)
    const diff = compareHistory(api, model, history)
    if (!diff) continue
    const failure = { seed, ...shrink(api, model, history, diff) }
    report(failure)
    failed++
    const group = groups.get(diff.paragraph) ?? { count: 0, shortest: failure }
    group.count++
    if (group.shortest.steps.length > failure.steps.length) group.shortest = failure
    groups.set(diff.paragraph, group)
  }
  return { first, count, failed, representations, paragraphs: Object.fromEntries(groups) }
}

export function runDifferential() {
  const first = Number(process.env.FIRST_SEED ?? 1),
    count = Number(process.env.COUNT ?? 300)
  const summary = sweep(loadAdapter(), first, count, (f) => console.log(JSON.stringify(f)))
  if (summary.failed) process.exitCode = 1
  console.log(JSON.stringify(summary))
}

if (import.meta.main) runDifferential()
