import { expect, test } from "bun:test"
import { SIGNAL_IDS } from "../conformance/vocabulary.ts"
import { type Plan, request, schedule, type Trial } from "./corpus.ts"
import { reduceBenchmark, verify } from "./reducer.ts"
import { type Driver, type Outcome, runBenchmark } from "./runner.ts"

const plan: Plan = { seed: 7, conditions: "a".repeat(64), surface: "synthetic", timeoutMs: 5000 }
function allRestored() {
  return {
    key_focus: true,
    window_raised: true,
    typing: true,
    pointer: true,
    clipboard: true,
    space: true,
    dialog: true,
    activation: true,
  }
}
function observation({ task, mode }: Trial): Extract<Outcome, { status: "observed" }> {
  const stop = task === "escape" || task === "cancel" || task === "revoke"
  const lease = mode === "foreground" && task !== "user-moved"
  return {
    status: "observed",
    otherWindowChanged: false,
    submissions: stop ? 0 : 1,
    effect: stop || task === "unconfirmed" ? task : task.endsWith("query") ? "09:30" : "Draft",
    metrics: {
      stagesMs: { modelWait: 2, ipc: 1, ax: 1, input: 1, settle: 2, paint: 1, restore: 1 },
      calls: 3,
      inputTokens: 10,
      outputTokens: 5,
      cells: 4,
      retries: 0,
      spotlight: 0,
      duplicateSends: 0,
      wrongInputs: 0,
      observerFaults: 0,
      returns: lease ? 1 : 0,
      signals: {
        key_focus: 0,
        window_raised: 0,
        typing: 0,
        pointer: 0,
        clipboard: 0,
        space: 0,
        dialog: 0,
        activation: 0,
      },
      ...(lease ? { restoredSignals: allRestored() } : {}),
    },
  }
}
function samples() {
  return [...schedule(plan)].map((trial, i) => ({
    trial,
    elapsedMs: 10 + Math.floor(i / 2),
    outcome: observation(trial),
  }))
}

test("#given anonymous drivers #when run #then pair by seed, alternate leads and separate cache states", async () => {
  const calls: string[] = []
  function driver(arm: string): Driver {
    return {
      conditions: plan.conditions,
      async run(t) {
        calls.push(arm)
        return observation(t)
      },
    }
  }
  await expect(
    runBenchmark(plan, { A: driver("A"), B: { ...driver("B"), conditions: "b".repeat(64) } }),
  ).rejects.toThrow("conditions mismatch")
  const rows = await runBenchmark(plan, { A: driver("A"), B: driver("B") })
  expect(rows).toHaveLength(360)
  expect(calls).toEqual(rows.map((r) => r.trial.arm))
  for (let i = 0; i < rows.length; i += 2) {
    const { arm, ...pair } = rows[i].trial
    expect(rows[i + 1].trial).toEqual({ ...pair, arm: arm === "A" ? "B" : "A" })
    if (pair.repeat) expect(rows[i - 36].trial.arm).not.toBe(arm)
  }
  expect(request(rows[2].trial).scenario).toMatchObject({ page: expect.stringMatching(/query.html\?slow$/) })
  const report = reduceBenchmark(plan, rows)
  expect(report.problems).toEqual([])
  expect(report.groups).toHaveLength(12)
  for (const g of report.groups) expect(g.success).toBe(g.mode === "all" ? 90 : g.mode === "foreground" ? 50 : 40)
})

test("#given an unknown task or unrestored foreground lease #then reject the run", () => {
  const rows = samples()
  const lease = rows.find((r) => r.trial.mode === "foreground" && r.trial.task !== "user-moved")
  if (!lease || !lease.outcome.metrics.restoredSignals) throw new Error("missing foreground lease sample")
  expect(() => verify(JSON.parse('{"task":"unknown","mode":"foreground"}'), lease.outcome)).toThrow(
    /unknown benchmark task/,
  )
  lease.outcome.metrics.restoredSignals.key_focus = false
  expect(reduceBenchmark(plan, rows).problems.map((p) => [p.status, p.reason])).toEqual([["failed", "disturbed"]])

  const missing = samples()
  const gap = missing.find((r) => r.trial.mode === "foreground" && r.trial.task !== "user-moved")
  if (!gap) throw new Error("missing foreground lease sample")
  delete gap.outcome.metrics.restoredSignals
  expect(reduceBenchmark(plan, missing).problems.map((p) => [p.status, p.reason])).toEqual([["unmeasured", "observer"]])
})

test("#given unequal outcomes #then retain failures and costs but exclude both partners from paired timing", () => {
  const rows = samples()
  rows[0].outcome.effect = "other"
  rows[1].outcome.metrics.calls = 99
  rows[2].outcome.metrics.signals.dialog = null
  const report = reduceBenchmark(plan, rows)
  expect(report.problems.map((r) => r.reason)).toEqual(["query-result", "observer"])
  for (const g of report.groups.filter((g) => g.cache === "cold" && g.mode === "all")) {
    expect(g.pairedSuccess.elapsedMs).toEqual({ n: 88, p50: 55.5, p95: 95 })
    expect(g.pairedSuccess.calls).toEqual({ n: 88, p50: 3, p95: 3 })
    expect(g.inputTokens).toBe(900)
    expect(g.outputTokens).toBe(450)
    expect(g.calls).toBe(g.arm === "A" ? 270 : 366)
    expect(g.stagesMs.modelWait).toEqual({ n: 90, p50: 2, p95: 2 })
    expect(g.successRate).toBe(89 / 90)
  }
})

test("#given transient background events or observation gaps #then restoration cannot erase them", () => {
  const rows = samples()
  const bg = rows.filter((r) => r.trial.mode === "background" && r.trial.arm === "B")
  SIGNAL_IDS.forEach((id, i) => {
    bg[i].outcome.metrics.signals[id] = 1
    bg[i + 8].outcome.metrics.signals[id] = null
  })
  bg[16].outcome.metrics.observerFaults = 1
  const g = reduceBenchmark(plan, rows).groups.find(
    (g) => g.mode === "background" && g.arm === "B" && g.cache === "cold",
  )
  expect(g).toMatchObject({ runs: 40, failed: 8, unmeasured: 9, observerGaps: 9, success: 23 })
  for (const id of SIGNAL_IDS) expect(g?.signals[id]).toEqual({ events: 1, missing: 1 })
})

test("#given incorrect fixture effects or interaction violations #then grade independently of driver status", () => {
  const rows = samples()
  const at = (task: Trial["task"], repeat = 0) => {
    const row = rows.find((r) => r.trial.task === task && r.trial.repeat === repeat)
    if (!row) throw new Error(`Missing fixture for ${task}, repeat ${repeat}`)
    return row.outcome
  }
  at("query").metrics.cells = 6
  at("slow-query").metrics.cells = 2
  at("native-form").effect = "other"
  at("two-windows").otherWindowChanged = true
  at("compaction").submissions = 2
  at("escape").submissions = 1
  at("cancel").effect = "revoke"
  at("revoke").metrics.returns = 2
  at("unconfirmed").metrics.retries = 1
  at("user-moved").metrics.returns = 1
  at("query", 1).metrics.spotlight = 1
  at("native-form", 1).metrics.duplicateSends = 1
  expect(reduceBenchmark(plan, rows).problems.map((r) => r.reason)).toEqual([
    "cell-budget",
    "cell-budget",
    "saved-title",
    "wrong-target",
    "duplicate",
    "stop",
    "stop",
    "restore",
    "uncertain-send",
    "restore",
    "spotlight",
    "duplicate",
  ])
})

test("#given incomplete or tampered evidence #then refuse the whole comparison", () => {
  const rows = samples()
  const [first, second, ...rest] = rows
  const { outcome } = first
  const { typing, ...partial } = outcome.metrics.signals
  for (const bad of [
    rows.slice(1),
    [second, second, ...rest],
    [second, first, ...rest],
    ...[
      { trial: { ...first.trial, conditions: "b".repeat(64) } },
      { elapsedMs: plan.timeoutMs },
      { elapsedMs: NaN },
      { outcome: { ...outcome, success: true } },
      { outcome: { ...outcome, metrics: { ...outcome.metrics, signals: partial } } },
      { outcome: { status: "unmeasured", reason: "deadline", metrics: null } },
      { outcome: { status: "unmeasured", reason: "aborted", metrics: null } },
      { outcome: { status: "timeout", reason: "deadline", metrics: null } },
    ].map((change) => [{ ...first, ...change }, second, ...rest]),
  ])
    expect(() => reduceBenchmark(plan, bad)).toThrow()
})

test("#when a driver throws, lacks support or emits invalid data #then retain all trials without exception text", async () => {
  const rows = await runBenchmark(plan, {
    A: {
      conditions: plan.conditions,
      async run() {
        throw Error("sensitive detail")
      },
    },
    B: {
      conditions: plan.conditions,
      async run(t) {
        if (t.repeat === 0) return { status: "unmeasured", reason: "unavailable", metrics: null }
        const value = observation(t)
        value.metrics.calls = -1
        return value
      },
    },
  })
  expect(JSON.stringify(rows)).not.toContain("sensitive detail")
  const report = reduceBenchmark(plan, rows)
  expect(report.problems).toHaveLength(360)
  for (const status of ["failed", "unmeasured"]) {
    expect(() =>
      reduceBenchmark(
        plan,
        rows.filter((r) => r.outcome.status !== status),
      ),
    ).toThrow()
  }
  expect(report.groups[0]).toMatchObject({
    failed: 90,
    missingMetrics: 90,
    pairedSuccess: { elapsedMs: { n: 0, p50: null, p95: null } },
  })
  expect(report.groups[3]).toMatchObject({ failed: 72, unmeasured: 18 })
  expect(report.problems.filter((p) => p.reason === "invalid-evidence")).toHaveLength(144)
})

test("#when a driver hangs #then abort it and account for every unstarted trial", async () => {
  const short = { ...plan, timeoutMs: 10 }
  const signals: AbortSignal[] = []
  const driver: Driver = {
    conditions: plan.conditions,
    run(_, signal) {
      signals.push(signal)
      return new Promise(() => {})
    },
  }
  const rows = await runBenchmark(short, { A: driver, B: driver })
  expect(signals).toHaveLength(1)
  expect(signals[0].aborted).toBe(true)
  const report = reduceBenchmark(short, rows)
  expect(report.groups[0]).toMatchObject({ timeout: 1, unmeasured: 89, successRate: 0 })
  expect(report.problems.filter((p) => p.reason === "aborted")).toHaveLength(359)
  expect(() => reduceBenchmark(short, rows.slice(1))).toThrow()
})
