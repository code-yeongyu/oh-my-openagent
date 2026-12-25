import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseFacts } from "./windows-full-ledger.ts"
import { combineRuns, type Facts, type Reading, type Verdict } from "./windows-full-verdicts.ts"
import {
  verdictCaptureExclusion,
  verdictForegroundAcquire,
  verdictLlHooks,
  verdictVirtualDesktop,
} from "./windows-lease-verdicts.ts"

const RUNNERS = ["windows-latest", "windows-11-arm"] as const
type Runner = (typeof RUNNERS)[number]

const LEASE_LEGS = [
  {
    leg: "foreground-acquire",
    question: "can a lease take the foreground for another process's window and put the origin back",
    judge: verdictForegroundAcquire,
  },
  {
    leg: "ll-hooks",
    question: "do low-level keyboard and mouse hooks see and drop untagged second-process input",
    judge: verdictLlHooks,
  },
  {
    leg: "capture-exclusion",
    question: "does WDA_EXCLUDEFROMCAPTURE keep an overlay window out of monitor frames",
    judge: verdictCaptureExclusion,
  },
  {
    leg: "virtual-desktop",
    question: "does activating a window on another virtual desktop visit it and can the origin be restored",
    judge: verdictVirtualDesktop,
  },
] as const satisfies readonly { leg: string; question: string; judge: (f: Facts) => Reading }[]

const VERDICTS: readonly Verdict[] = ["CONFIRMS", "CONTRADICTS", "UNMEASURED"]
const HEADER = "question\tleg\trunner\tverdict\tevidence\trerun\thost\tmeasured_at"

type LeaseRow = {
  readonly question: string
  readonly leg: string
  readonly runner: Runner
  readonly verdict: Verdict
  readonly evidence: string
  readonly rerun: string
  readonly host: string
  readonly measuredAt: string
}

const hostOf = (runner: Runner, facts: readonly Facts[]): string => {
  const image = facts.map((f) => f["image"]).find((v) => typeof v === "string")
  return `hosted ${runner} (${typeof image === "string" ? image : "image unknown"})`
}

function leaseLedgerRows(facts: readonly Facts[], measuredAt: string): readonly LeaseRow[] {
  return RUNNERS.flatMap((runner) => {
    const mine = facts.filter((f) => f["runner"] === runner)
    return LEASE_LEGS.map(({ leg, question, judge }) => {
      const runs = mine.filter((f) => f.leg === leg)
      const r: Reading =
        runs.length === 1
          ? { verdict: "UNMEASURED", evidence: "missing repeat observation" }
          : combineRuns(runs.map(judge))
      return {
        question,
        leg,
        runner,
        verdict: r.verdict,
        evidence: r.evidence,
        rerun: "computer-live-windows-lease.yml",
        host: hostOf(runner, runs),
        measuredAt: runs.length ? measuredAt : "-",
      }
    })
  })
}

const cell = (s: string) => s.replace(/[\t\r\n]+/g, " ").trim()

function leaseLedgerTsv(rows: readonly LeaseRow[]): string {
  const lines = rows.map((r) =>
    [r.question, r.leg, r.runner, r.verdict, r.evidence, r.rerun, r.host, r.measuredAt].map(cell).join("\t"),
  )
  return `${[HEADER, ...lines].join("\n")}\n`
}

const keyOf = (leg: string, runner: string) => `${leg}@${runner}`
const EXPECTED = RUNNERS.flatMap((runner) => LEASE_LEGS.map(({ leg }) => keyOf(leg, runner)))

export function validateLeaseLedger(tsv: string): readonly string[] {
  const lines = tsv.split(/\r?\n/).filter((l) => l !== "")
  const errors: string[] = []
  if (lines[0] !== HEADER) errors.push(`header is not '${HEADER}'`)
  const seen: string[] = []
  for (const [i, line] of lines.slice(1).entries()) {
    const c = line.split("\t")
    const key = keyOf(c[1] ?? "", c[2] ?? "")
    if (c.length !== 8) errors.push(`row ${i + 1}: ${c.length} columns, expected 8`)
    if (!EXPECTED.includes(key)) errors.push(`row ${i + 1}: unknown leg and runner ${key}`)
    if (!VERDICTS.some((v) => v === c[3]))
      errors.push(`row ${i + 1}: verdict ${c[3] ?? ""} is not one of ${VERDICTS.join("|")}`)
    if (c.some((v) => !v.trim())) errors.push(`row ${i + 1}: blank cell`)
    if (c[0] !== LEASE_LEGS.find(({ leg }) => leg === c[1])?.question) errors.push(`wrong question for ${key}`)
    if (
      !(c[3] === "UNMEASURED" && c[7] === "-") &&
      (!Number.isFinite(Date.parse(c[7])) || new Date(c[7]).toISOString() !== c[7])
    )
      errors.push(`invalid timestamp for ${key}`)
    if (seen.includes(key)) errors.push(`row ${i + 1}: duplicate ${key}`)
    seen.push(key)
  }
  for (const k of EXPECTED) if (!seen.includes(k)) errors.push(`missing ${k}`)
  return errors
}

const verdictsOf = (tsv: string): ReadonlyMap<string, string> =>
  new Map(
    tsv
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.split("\t"))
      .map(([, leg = "", runner = "", verdict = ""]) => [keyOf(leg, runner), verdict]),
  )

// Every leg and runner whose verdict differs between the committed ledger and a fresh one; evidence may change freely.
export function compareLeaseLedgers(committedTsv: string, freshTsv: string): readonly string[] {
  const errors = [...validateLeaseLedger(committedTsv), ...validateLeaseLedger(freshTsv)]
  if (errors.length) return errors
  const committed = verdictsOf(committedTsv)
  const fresh = verdictsOf(freshTsv)
  return EXPECTED.flatMap((key) => {
    const before = committed.get(key) ?? "absent"
    const after = fresh.get(key) ?? "absent"
    const [leg, runner] = key.split("@")
    return before === after ? [] : [`leg ${leg} on ${runner}: committed ${before}, measured ${after}`]
  })
}

export type LeaseRunComparison = {
  readonly errors: readonly string[]
  readonly promotions: readonly string[]
}

// Completeness and baseline drift are independent: incomplete fresh rows fail, a first measurement of an UNMEASURED
// baseline row is a promotion, and a committed measured verdict must not drift.
export function compareLeaseRun(committedTsv: string, freshTsv: string): LeaseRunComparison {
  const invalid = [...validateLeaseLedger(committedTsv), ...validateLeaseLedger(freshTsv)]
  if (invalid.length) return { errors: invalid, promotions: [] }
  const committed = verdictsOf(committedTsv)
  const fresh = verdictsOf(freshTsv)
  const errors: string[] = []
  const promotions: string[] = []
  for (const key of EXPECTED) {
    const [leg, runner] = key.split("@")
    const before = committed.get(key) ?? "absent"
    const after = fresh.get(key) ?? "absent"
    if (after === "UNMEASURED") {
      errors.push(`incomplete lease measurements: leg ${leg} on ${runner}`)
    } else if (before === "UNMEASURED") {
      promotions.push(`promote leg ${leg} on ${runner}: UNMEASURED -> ${after}`)
    } else if (before !== after) {
      errors.push(`leg ${leg} on ${runner}: committed ${before}, measured ${after}`)
    }
  }
  return { errors, promotions }
}

export function gradeLease(files: ReadonlyMap<string, string>): string {
  const facts: Facts[] = []
  for (const [runner, text] of files) {
    const parsed = parseFacts(text)
    if (parsed.rejected || !RUNNERS.some((r) => r === runner)) throw new Error(`invalid facts file for ${runner}`)
    for (const f of parsed.facts) {
      if (f.runner !== runner || !LEASE_LEGS.some(({ leg }) => leg === f.leg) || (f.run !== 1 && f.run !== 2))
        throw new Error(`invalid observation identity for ${runner}`)
      if (facts.some((prev) => prev.runner === runner && prev.leg === f.leg && prev.run === f.run))
        throw new Error(`duplicate ${f.leg}@${runner} run ${f.run}`)
      facts.push(f)
    }
  }
  return leaseLedgerTsv(leaseLedgerRows(facts, new Date().toISOString()))
}

if (import.meta.main) {
  const [command, path, output] = process.argv.slice(2)
  const read = (file: string) => readFileSync(file, "utf8")
  let errors: readonly string[]
  let promotions: readonly string[] = []
  if (command === "grade" && path && output && existsSync(path)) {
    const files = new Map<string, string>()
    for (const runner of RUNNERS) {
      const file = join(path, `${runner}.jsonl`)
      if (existsSync(file)) files.set(runner, read(file))
    }
    const ledger = gradeLease(files)
    errors = validateLeaseLedger(ledger)
    if (!errors.length) writeFileSync(output, ledger)
  } else if (command === "validate" && path) {
    errors = validateLeaseLedger(read(path))
  } else if (command === "compare" && path && output) {
    const result = compareLeaseRun(read(path), read(output))
    errors = result.errors
    promotions = result.promotions
  } else
    throw new Error(
      "expected grade <facts-dir> <output.tsv>, validate <ledger.tsv> or compare <baseline.tsv> <fresh.tsv>",
    )
  if (promotions.length) {
    console.log(promotions.join("\n"))
    console.log("update script/qa/computer/probes/hosted-windows-live/lease.tsv with the fresh measured ledger")
  }
  if (errors.length) {
    console.error(errors.join("\n"))
    process.exitCode = 1
  } else console.log(`lease ledger ${command}: ${EXPECTED.length} rows`)
}
