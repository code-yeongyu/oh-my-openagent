import { isDeepStrictEqual } from "node:util"
import { z } from "zod"
import { SIGNAL_IDS } from "../conformance/vocabulary.ts"
import { arms, caches, type Plan, planSchema, schedule, type Trial } from "./corpus.ts"
import { type Outcome, sampleSchema, stages } from "./runner.ts"

export type FailureReason =
  | "wrong-target"
  | "duplicate"
  | "spotlight"
  | "restore"
  | "disturbed"
  | "cell-budget"
  | "query-result"
  | "stop"
  | "uncertain-send"
  | "saved-title"

const foregroundLease = (mode: Trial["mode"], task: Trial["task"]) => mode === "foreground" && task !== "user-moved"

export function verify(
  { task, mode }: Pick<Trial, "task" | "mode">,
  result: Extract<Outcome, { status: "observed" }>,
): FailureReason | null {
  const { metrics, submissions, effect } = result
  if (metrics.wrongInputs || result.otherWindowChanged) return "wrong-target"
  if (metrics.duplicateSends || submissions > 1) return "duplicate"
  if (metrics.spotlight) return "spotlight"
  if (metrics.returns !== (foregroundLease(mode, task) ? 1 : 0)) return "restore"
  if (mode === "background" && Object.values(metrics.signals).some((n) => n !== null && n > 0)) return "disturbed"
  const restored = metrics.restoredSignals
  if (foregroundLease(mode, task) && restored && SIGNAL_IDS.some((id) => restored[id] === false)) return "disturbed"
  switch (task) {
    case "query":
    case "slow-query":
      if (metrics.cells < 3 || metrics.cells > 5) return "cell-budget"
      return effect === "09:30" && submissions === 1 ? null : "query-result"
    case "escape":
    case "cancel":
    case "revoke":
      return effect === task && submissions === 0 ? null : "stop"
    case "unconfirmed":
      return effect === task && submissions === 1 && metrics.retries === 0 ? null : "uncertain-send"
    case "native-form":
    case "two-windows":
    case "compaction":
    case "user-moved":
    case "same-space":
    case "other-space":
    case "concurrent-typing":
      return effect === "Draft" && submissions === 1 ? null : "saved-title"
    default: {
      const exhaustive: never = task
      throw new Error(`unknown benchmark task: ${String(exhaustive)}`)
    }
  }
}

function grade(trial: Trial, sample: z.infer<typeof sampleSchema>) {
  const { elapsedMs, outcome } = sample
  if (elapsedMs >= trial.timeoutMs && outcome.status !== "timeout") throw new RangeError("hidden timeout")
  const { metrics } = outcome
  const restorationGap =
    outcome.status === "observed" &&
    foregroundLease(trial.mode, trial.task) &&
    (!outcome.metrics.restoredSignals || Object.values(outcome.metrics.restoredSignals).includes(null))
  const gap = !metrics || metrics.observerFaults > 0 || Object.values(metrics.signals).includes(null) || restorationGap
  const facts = { trial, elapsedMs, metrics, gap }
  if (outcome.status !== "observed") return { ...facts, status: outcome.status, reason: outcome.reason }
  const failure = verify(trial, outcome)
  if (failure) return { ...facts, status: "failed", reason: failure } as const
  if (gap) return { ...facts, status: "unmeasured", reason: "observer" } as const
  return { ...facts, status: "success", reason: null } as const
}

type Row = ReturnType<typeof grade>
function distribution(values: number[]) {
  values.sort((a, b) => a - b)
  const n = values.length
  return {
    n,
    p50: n ? (values[Math.floor((n - 1) / 2)] + values[Math.floor(n / 2)]) / 2 : null,
    p95: values[Math.ceil(n * 0.95) - 1] ?? null,
  }
}

function summarize(rows: readonly Row[], paired: readonly Row[]) {
  const measured = rows.flatMap((row) => row.metrics ?? [])
  const counts = { success: 0, failed: 0, timeout: 0, unmeasured: 0 }
  for (const row of rows) counts[row.status]++
  const total = (
    key:
      "calls" | "inputTokens" | "outputTokens" | "cells" | "retries" | "wrongInputs" | "duplicateSends" | "spotlight",
  ) => measured.reduce((sum, m) => sum + m[key], 0)
  return {
    runs: rows.length,
    ...counts,
    successRate: counts.success / rows.length,
    missingMetrics: rows.length - measured.length,
    observerGaps: rows.filter((r) => r.gap).length,
    calls: total("calls"),
    inputTokens: total("inputTokens"),
    outputTokens: total("outputTokens"),
    cells: total("cells"),
    retries: total("retries"),
    wrongInputs: total("wrongInputs"),
    duplicateSends: total("duplicateSends"),
    spotlight: total("spotlight"),
    signals: Object.fromEntries(
      SIGNAL_IDS.map((id) => [
        id,
        {
          events: measured.reduce((sum, m) => sum + (m.signals[id] ?? 0), 0),
          missing: rows.filter((r) => r.metrics?.signals[id] == null).length,
        },
      ]),
    ),
    stagesMs: Object.fromEntries(stages.map((stage) => [stage, distribution(measured.map((m) => m.stagesMs[stage]))])),
    pairedSuccess: {
      elapsedMs: distribution(paired.map((r) => r.elapsedMs)),
      calls: distribution(paired.flatMap((r) => r.metrics?.calls ?? [])),
    },
  }
}

export function reduceBenchmark(input: Plan, raw: unknown) {
  const plan = planSchema.parse(input)
  const expected = [...schedule(plan)]
  const samples = z
    .array(sampleSchema.extend({ trial: z.unknown() }))
    .length(expected.length)
    .parse(raw)
  let aborted = false
  const rows = samples.map(({ trial, ...sample }, i) => {
    if (!isDeepStrictEqual(trial, expected[i])) throw new RangeError(`schedule mismatch at ${i}`)
    const skipped = sample.outcome.status === "unmeasured" && sample.outcome.reason === "aborted"
    if (aborted !== skipped || (skipped && (sample.elapsedMs !== 0 || sample.outcome.metrics !== null)))
      throw new RangeError(`invalid timeout suffix at ${i}`)
    aborted ||= sample.outcome.status === "timeout"
    return grade(expected[i], sample)
  })
  const paired = rows.filter((r, i) => r.status === "success" && rows[i ^ 1].status === "success")
  const groups = caches.flatMap((cache) =>
    arms.flatMap((arm) =>
      ["all", "foreground", "background"].map((mode) => {
        const matches = (r: Row) =>
          r.trial.cache === cache && r.trial.arm === arm && (mode === "all" || r.trial.mode === mode)
        return { cache, arm, mode, ...summarize(rows.filter(matches), paired.filter(matches)) }
      }),
    ),
  )
  return { plan, groups, problems: rows.filter((r) => r.status !== "success") }
}

if (import.meta.main) {
  const [plan, rows] = Bun.argv.slice(2)
  if (!plan || !rows) throw new TypeError("usage: reducer.ts plan.json rows.json")
  const report = reduceBenchmark(await Bun.file(plan).json(), await Bun.file(rows).json())
  console.log(JSON.stringify(report, null, 2))
  if (report.problems.length) process.exitCode = 1
}
