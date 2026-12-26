// Turns what the hosted Windows jobs recorded (windows-live-leg.sh) into one receipt per leg.

import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { z } from "zod"

import { catalogFor, cellId } from "../conformance/catalog.ts"
import { buildReport } from "../conformance/report.ts"
import { RUN_SCHEMA, runFileSchema } from "../conformance/vocabulary.ts"
import type { ScenarioOutcome, ScenarioReceipt } from "./live-set.ts"
import { parseFacts } from "./windows-full-ledger.ts"
import { combineRuns, type Facts, type Reading } from "./windows-full-verdicts.ts"
import { RUNNERS, type Runner, WINDOWS_LEGS, type WindowsLeg } from "./windows-live-set.ts"

const GUARD = resolve(import.meta.dir, "windows-placement-reader-guard.sh")

const recordSchema = z.object({
  leg: z.string(),
  test: z.string(),
  runner: z.enum([RUNNERS.x64.label, RUNNERS.arm64.label]),
  image: z.string().min(1),
  processor: z.string(),
  sha: z.string(),
  exit: z.number().int(),
  durationMs: z.number().nonnegative(),
  load: z.array(z.object({ cores: z.number().positive(), queue: z.number(), busy: z.number() })),
})
export type LegRecord = z.infer<typeof recordSchema> & { readonly log: string }

const SUFFIX = ".record.json"

/** Every record below `dir`, each with the transcript beside it. */
export function readRecords(dir: string): LegRecord[] {
  return [...new Bun.Glob(`**/*${SUFFIX}`).scanSync(dir)].sort().map((name) => {
    const path = join(dir, name)
    const record = recordSchema.parse(JSON.parse(readFileSync(path, "utf8")))
    return { ...record, log: `${path.slice(0, -SUFFIX.length)}.log` }
  })
}

const failed = (detail: string): ScenarioOutcome => ({ kind: "fail", detail })

function cellsProblem(expected: readonly string[], transcript: string): string | undefined {
  const rows = transcript.split(/\r?\n/).filter((line) => line.startsWith("CELL "))
  let results: unknown[]
  try {
    results = rows.map((row) => JSON.parse(row.slice("CELL ".length)))
  } catch (error) {
    if (error instanceof SyntaxError) return `malformed CELL row: ${error.message}`
    throw error
  }
  const run = runFileSchema.safeParse({
    schema: RUN_SCHEMA,
    driver: "engine",
    os: "windows",
    session: "console",
    results,
  })
  if (!run.success) return `malformed CELL row: ${run.error.issues[0]?.message ?? "schema mismatch"}`
  const cells = catalogFor(run.data.os, run.data.session).filter((cell) => expected.includes(cellId(cell)))
  const report = buildReport(cells, run.data.results)
  // No recorder watches Windows yet, so a cell that is whole in every other way still reads `unobserved`.
  return report.failed + report.skipped > 0 ? report.problems.join("; ") : undefined
}

function testProblem(test: string, cells: readonly string[] | undefined, log: string): string | undefined {
  if (Bun.spawnSync(["bash", GUARD, log, test]).exitCode !== 0) return `not exactly one passing ${test}`
  const transcript = readFileSync(log, "utf8")
  const unmeasured = transcript.split(/\r?\n/).find((line) => line.startsWith("UNMEASURED"))
  return unmeasured ?? (cells === undefined ? undefined : cellsProblem(cells, transcript))
}

function probeProblem(leg: string, judge: (facts: Facts) => Reading, log: string): string | undefined {
  const lines = readFileSync(log, "utf8").split(/\r?\n/)
  const { facts } = parseFacts(lines.filter((line) => line.startsWith("{")).join("\n"))
  const { verdict, evidence } = combineRuns(facts.filter((fact) => fact["leg"] === leg).map(judge))
  return verdict === "CONFIRMS" ? undefined : `${verdict}: ${evidence}`
}

function outcomeOf(leg: WindowsLeg, runner: Runner, record: LegRecord, sha: string): ScenarioOutcome {
  const { processor } = RUNNERS[runner]
  if (leg.owed?.[runner] !== undefined || leg.proof.kind === "none")
    return failed("a record exists for a leg this runner cannot carry")
  if (record.sha !== sha) return failed(`recorded at commit ${record.sha}, not ${sha}`)
  if (record.processor !== processor) return failed(`recorded on ${record.processor}, not ${processor}`)
  const test = leg.proof.kind === "test" ? leg.proof.test : "-"
  if (record.test !== test) return failed(`recorded ${record.test}, not ${test}`)
  if (record.exit !== 0) return failed(`exit ${record.exit}`)
  const problem =
    leg.proof.kind === "test"
      ? testProblem(leg.proof.test, leg.proof.cells, record.log)
      : probeProblem(leg.leg, leg.proof.judge, record.log)
  return problem === undefined ? { kind: "pass", oracle: leg.oracle, refusalLeg: leg.refusal } : failed(problem)
}

/** Windows has no load average: the busy cores plus the threads waiting for one, averaged over the leg. */
function loadOf(record: LegRecord): number {
  const loads = record.load.map(({ cores, queue, busy }) => (busy / 100) * cores + queue)
  return loads.reduce((sum, load) => sum + load, 0) / loads.length
}

export function coresOf(runner: Runner, records: readonly LegRecord[]): number {
  const own = records.filter((record) => record.runner === RUNNERS[runner].label)
  const cores = own.flatMap((record) => record.load.map((sample) => sample.cores))
  return cores.length === 0 ? 0 : Math.min(...cores)
}

export function receiptsOf(runner: Runner, records: readonly LegRecord[], sha: string): ScenarioReceipt[] {
  const own = records.filter((record) => record.runner === RUNNERS[runner].label)
  const recorded = own.map((record): ScenarioReceipt => {
    const leg = WINDOWS_LEGS.find((candidate) => candidate.leg === record.leg)
    return {
      scenario: record.leg,
      route: "none",
      durationMs: record.durationMs,
      hostLoad: loadOf(record),
      outcome: leg === undefined ? failed("not a leg of this set") : outcomeOf(leg, runner, record, sha),
    }
  })
  const silent = WINDOWS_LEGS.filter((leg) => !own.some((record) => record.leg === leg.leg)).map(
    (leg): ScenarioReceipt => {
      const reason = leg.owed?.[runner]
      return {
        scenario: leg.leg,
        route: "none",
        durationMs: 0,
        hostLoad: 0,
        outcome: reason === undefined ? failed("UNMEASURED: its job left no record") : { kind: "owed", reason },
      }
    },
  )
  return [...recorded, ...silent]
}
