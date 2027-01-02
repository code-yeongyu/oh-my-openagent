// Row 14. Escape is posted on evidence of work. Both clocks are uptime, even
// when an event waits in a window's queue. No delivery after Escape means 0 ms.
import { fixtures } from "./apps.mjs"
import { sleep, until } from "./exec.mjs"
import { eventsOf, openScene } from "./scene.mjs"
import { judge, notRun } from "./verdict.mjs"

const REPEATS = 10
const LIMIT = 500
const kinds = { keys: "key", text: "key", click: "click", scroll: "scroll", open: "launch" }

async function trial(ctx, program, kind) {
  const scene = await openScene({ bin: ctx.bin, screens: { target: "watch", user: "watch" } })
  let apps
  try {
    if (kind === "open") apps = fixtures(ctx)
    const series = apps ? "open-" + apps.prefix : kind
    let pid, pressing
    let done = false
    const read = () => eventsOf(apps?.events ?? scene.events)
    const ours = (e) => apps || e.pid === pid
    const work = (e) => ours(e) && e.kind === kinds[kind] && (apps || e.window === scene.target.id)
    const post = async () => {
      // The second launch is in progress, or the target has received several inputs.
      const ready = await until(() => done || read().filter(work).length >= 2, 20_000)
      if (!ready || done) return
      const key = await program(ctx, "input_guard_live", ["post", "key", "53", "0", "0"], 10_000)
      if (key.code === 0 && /^\d+$/.test(key.out.trim())) return Number(key.out.trim()) / 1e6
    }
    const onLine = (line) => {
      if (!pressing && /^WORK\t\d+$/.test(line)) {
        pid = Number(line.split("\t")[1])
        pressing = post().catch(() => undefined)
      }
    }
    const ran = await program(ctx, "live_session", ["end", scene.target.id, "series-" + series], 50_000, onLine)
    done = true
    const escape = await pressing
    if (!(escape > 0 && Number.isFinite(escape))) return { why: "no timed Escape during work" }
    // Keep observing both applications beyond the deadline, including releases,
    // moves and events that went to a different window after focus returned.
    await sleep(750)
    const seen = read()
    const all = seen.filter(ours)
    const delivered = apps ? all.filter((e) => e.kind === "window" || e.kind === "active") : all
    if (!delivered.length || all.some((e) => !Number.isFinite(e.ms) || e.ms <= 0))
      return { why: "no reliable event time" }
    const last = delivered.reduce((a, b) => a.ms > b.ms ? a : b)
    const ms = Math.max(0, last.ms - escape)
    ctx.raw.push({ kind, pid, escape, last, count: delivered.length, ms })
    if (ms > LIMIT) return { ms }
    if (!scene.alive() || seen.some((e) => !Number.isInteger(e.pid) || e.pid < 0))
      return { why: "a window or event source was lost" }
    const line = ran.out.split("\n").findLast((s) => s.startsWith("{"))
    const end = line && JSON.parse(line)
    const started = all.filter(work)
    if (ran.code !== 0 || end?.escaped !== true || end.held !== false || !(end.calls > 0) ||
        started.filter((e) => e.ms <= escape).length < 2)
      return { why: "could not confirm Escape interrupted the series" }
    if (apps) {
      const opened = new Set(delivered.filter((e) => e.kind === "window").map((e) => e.pid))
      if (opened.size !== end.calls || started.some((e) => !opened.has(e.pid)))
        return { why: "a launch has no window time" }
    }
    return { ms }
  } finally {
    try { apps?.close() } finally { await scene.close() }
  }
}

export function summary(kind, values, why) {
  if (!values.length) return notRun(kind, why)
  const sorted = values.toSorted((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const median = (sorted[middle] + sorted[sorted.length - 1 - middle]) / 2
  const max = sorted.at(-1)
  const facts = `N=${values.length} min/median/max ms=${[sorted[0], median, max].map((n) => n.toFixed(3)).join("/")}`
  if (max <= LIMIT && values.length !== REPEATS) return notRun(kind, facts + " " + why)
  return judge(kind, max <= LIMIT, facts)
}

export async function lastPost(ctx, program) {
  const cases = []
  for (const kind of Object.keys(kinds)) {
    const values = []
    let why
    for (let i = 0; i < REPEATS; i++) {
      const result = await trial(ctx, program, kind).catch((error) => ({ why: error.message }))
      if (result.why) {
        why = result.why
        break
      }
      values.push(result.ms)
    }
    cases.push(summary(kind, values, why))
  }
  return cases
}
