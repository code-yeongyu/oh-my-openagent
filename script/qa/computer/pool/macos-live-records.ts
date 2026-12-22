// Turns what macos-legs.ts recorded on one runner into one receipt per leg.

import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

import { IMAGES } from "../probes/hosted-macos-live-ledger.ts"
import type { ScenarioOutcome, ScenarioReceipt } from "./live-set.ts"
import { type Image, isRunName, MACOS_LEGS, type MacosLeg, RUNS, type RunName, SELF_TEST } from "./macos-live-set.ts"

const recordSchema = z.object({
  run: z.string().refine(isRunName, "not a run of the set"),
  image: z.enum(IMAGES),
  sha: z.string(),
  startedMs: z.number(),
  endedMs: z.number(),
  /** `null` when the run was ended at its limit. */
  exit: z.number().int().nullable(),
  cores: z.number().positive(),
  load: z.array(z.number()),
})
type RunRecord = z.infer<typeof recordSchema>
export type RecordedRun = RunRecord & { readonly transcript: string }

const SUFFIX = ".record.json"

export function writeRecord(dir: string, record: RunRecord): void {
  writeFileSync(join(dir, `${record.run}${SUFFIX}`), `${JSON.stringify(record)}\n`)
}

export const transcriptPath = (dir: string, run: RunName): string => join(dir, `${run}.log`)

/** Every record below `dir`, each with the transcript beside it. */
export function readRecords(dir: string): RecordedRun[] {
  return [...new Bun.Glob(`**/*${SUFFIX}`).scanSync(dir)].sort().map((name) => {
    const path = join(dir, name)
    const record = recordSchema.parse(JSON.parse(readFileSync(path, "utf8")))
    return { ...record, transcript: readFileSync(`${path.slice(0, -SUFFIX.length)}.log`, "utf8") }
  })
}

function runProblem(name: RunName, records: readonly RecordedRun[], sha: string): string | undefined {
  const [record] = records
  if (record === undefined) return "UNMEASURED: it left no record"
  if (records.length > 1) return `recorded ${records.length} times`
  if (record.sha !== sha) return `recorded at commit ${record.sha}, not ${sha}`
  if (record.exit === null) return `ended at its limit of ${RUNS[name].limitMs} ms`
  const exits: readonly number[] = RUNS[name].exits
  return exits.includes(record.exit) ? undefined : `exit ${record.exit}`
}

function outcomeOf(leg: MacosLeg, records: readonly RecordedRun[], sha: string, blind: string | undefined) {
  const proof = "owed" in leg ? leg.sees : leg
  if (proof !== undefined) {
    const own = records.filter((record) => record.run === proof.run)
    const problem = runProblem(proof.run, own, sha) ?? proof.judge(own[0]?.transcript ?? "")
    if (problem !== undefined) return { kind: "fail", detail: problem } satisfies ScenarioOutcome
    if (blind !== undefined && leg.leg !== SELF_TEST) return { kind: "fail", detail: blind } satisfies ScenarioOutcome
  }
  return "owed" in leg
    ? ({ kind: "owed", reason: leg.owed } satisfies ScenarioOutcome)
    : ({ kind: "pass", oracle: leg.oracle, refusalLeg: leg.refusal } satisfies ScenarioOutcome)
}

/** Why no other leg may be counted: the detectors were not all shown to fire before the first of them ran. */
function blindness(records: readonly RecordedRun[], sha: string): string | undefined {
  const own = records.filter((record) => record.run === SELF_TEST)
  const [test] = own
  const leg = MACOS_LEGS.find((candidate) => candidate.leg === SELF_TEST)
  if (test === undefined || leg === undefined) return "no sentinel self-test ran, so nothing here was watched"
  if (outcomeOf(leg, own, sha, undefined).kind !== "pass")
    return "the sentinel self-test failed, so nothing here was watched"
  return records.some((record) => record.run !== SELF_TEST && record.startedMs < test.endedMs)
    ? "a leg started before the sentinel self-test ended"
    : undefined
}

export function coresOf(records: readonly RecordedRun[]): number {
  return records.length === 0 ? 0 : Math.min(...records.map((record) => record.cores))
}

export function receiptsOf(image: Image, all: readonly RecordedRun[], sha: string): ScenarioReceipt[] {
  const records = all.filter((record) => record.image === image)
  const blind = blindness(records, sha)
  return MACOS_LEGS.map((leg) => {
    const run = "owed" in leg ? leg.sees?.run : leg.run
    const record = records.find((candidate) => candidate.run === run)
    return {
      scenario: leg.leg,
      route: "none",
      durationMs: record === undefined ? 0 : record.endedMs - record.startedMs,
      // No sample is NaN, never 0: an unread load must not look like an idle host.
      hostLoad: record === undefined ? 0 : Math.max(...(record.load.length === 0 ? [Number.NaN] : record.load)),
      outcome: outcomeOf(leg, records, sha, blind),
    }
  })
}
