import { z } from "zod"
import { SIGNAL_IDS } from "../conformance/vocabulary.ts"
import { type Arm, type Plan, request, schedule } from "./corpus.ts"

const count = z.int().nonnegative()
const ms = z.number().nonnegative()
export const stages = ["modelWait", "ipc", "ax", "input", "settle", "paint", "restore"] as const
const metrics = z.strictObject({
  stagesMs: z.record(z.enum(stages), ms),
  calls: count,
  inputTokens: count,
  outputTokens: count,
  cells: count,
  retries: count,
  spotlight: count,
  duplicateSends: count,
  wrongInputs: count,
  signals: z.record(z.enum(SIGNAL_IDS), count.nullable()),
  restoredSignals: z.record(z.enum(SIGNAL_IDS), z.boolean().nullable()).optional(),
  observerFaults: count,
  returns: count,
})
const observed = z.strictObject({
  status: z.literal("observed"),
  metrics,
  effect: z.enum(["09:30", "Draft", "escape", "cancel", "revoke", "unconfirmed", "other"]),
  submissions: count,
  otherWindowChanged: z.boolean(),
})
const outcome = z.discriminatedUnion("status", [
  observed,
  z.strictObject({
    status: z.literal("failed"),
    reason: z.enum(["driver", "invalid-evidence", "verification"]),
    metrics: metrics.nullable(),
  }),
  z.strictObject({ status: z.literal("timeout"), reason: z.literal("deadline"), metrics: metrics.nullable() }),
  z.strictObject({
    status: z.literal("unmeasured"),
    reason: z.enum(["unavailable", "aborted"]),
    metrics: metrics.nullable(),
  }),
])
export type Outcome = z.infer<typeof outcome>
export const sampleSchema = z.strictObject({ elapsedMs: ms, outcome })
export interface Driver {
  readonly conditions: string
  readonly run: (trial: ReturnType<typeof request>, signal: AbortSignal) => Promise<Outcome>
}

async function measure(driver: Driver, trial: ReturnType<typeof request>) {
  const controller = new AbortController()
  const expired = Promise.withResolvers<Outcome>()
  const deadline = { status: "timeout", reason: "deadline", metrics: null } as const
  const timeoutMs = trial.timeoutMs
  const timer = setTimeout(() => expired.resolve(deadline), timeoutMs)
  const start = performance.now()
  let result: Outcome
  try {
    const parsed = outcome.safeParse(await Promise.race([driver.run(trial, controller.signal), expired.promise]))
    result =
      parsed.success && !(parsed.data.status === "unmeasured" && parsed.data.reason === "aborted")
        ? parsed.data
        : { status: "failed", reason: "invalid-evidence", metrics: null }
  } catch {
    // Driver exceptions may include screen contents. Keep only a closed reason code.
    result = { status: "failed", reason: "driver", metrics: null }
  } finally {
    clearTimeout(timer)
  }
  const elapsedMs = performance.now() - start
  if (elapsedMs >= timeoutMs) result = { ...deadline, metrics: result.metrics }
  if (result.status === "timeout") controller.abort()
  return { elapsedMs, outcome: result }
}

export async function runBenchmark(input: Plan, drivers: Readonly<Record<Arm, Driver>>) {
  for (const driver of [drivers.A, drivers.B]) {
    if (driver.conditions !== input.conditions) throw new RangeError("driver conditions mismatch")
  }
  const rows = []
  let aborted = false
  for (const trial of schedule(input)) {
    if (aborted) {
      rows.push({ trial, elapsedMs: 0, outcome: { status: "unmeasured", reason: "aborted", metrics: null } as const })
      continue
    }
    const sample = await measure(drivers[trial.arm], request(trial))
    rows.push({ trial, ...sample })
    // Never start another arm on top of a driver that may still own the target.
    aborted = sample.outcome.status === "timeout"
  }
  return rows
}
