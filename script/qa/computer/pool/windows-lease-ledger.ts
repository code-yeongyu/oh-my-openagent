// The lease ledger crates/omo-computer-backend-win32/probes/hosted-windows-lease.tsv: one row per lease question and
// hosted runner, each judged only on the facts that runner produced.
import { combineRuns, type Facts, type Reading, type Verdict } from "./windows-full-verdicts.ts"
import {
  verdictCaptureExclusion,
  verdictForegroundAcquire,
  verdictLlHooks,
  verdictVirtualDesktop,
} from "./windows-lease-verdicts.ts"

export const RUNNERS = ["windows-latest", "windows-11-arm"] as const
type Runner = (typeof RUNNERS)[number]

export const LEASE_LEGS = [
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
const PROBE = "script/qa/computer/probes/hosted-windows-live.ps1"

export type LeaseRow = {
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

export function leaseLedgerRows(facts: readonly Facts[], measuredAt: string): readonly LeaseRow[] {
  return RUNNERS.flatMap((runner) => {
    const mine = facts.filter((f) => f["runner"] === runner)
    return LEASE_LEGS.map(({ leg, question, judge }) => {
      const r = combineRuns(mine.filter((f) => f["leg"] === leg).map(judge))
      return {
        question,
        leg,
        runner,
        verdict: r.verdict,
        evidence: r.evidence,
        rerun: `powershell -NoProfile -ExecutionPolicy Bypass -File ${PROBE} -Leg ${leg} -Runner ${runner} -Out facts.jsonl (job lease of computer-live-windows-full.yml)`,
        host: hostOf(runner, mine),
        measuredAt,
      }
    })
  })
}

const cell = (s: string) => s.replace(/[\t\r\n]+/g, " ").trim()

export function leaseLedgerTsv(rows: readonly LeaseRow[]): string {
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
    if ((c[4] ?? "").trim() === "") errors.push(`row ${i + 1}: empty evidence`)
    if (seen.includes(key)) errors.push(`row ${i + 1}: duplicate ${key}`)
    seen.push(key)
  }
  for (const k of EXPECTED) if (!seen.includes(k)) errors.push(`missing ${k}`)
  return errors
}

// Every leg and runner whose verdict differs between the committed ledger and a fresh one; evidence may change freely.
export function compareLeaseLedgers(committedTsv: string, freshTsv: string): readonly string[] {
  const read = (tsv: string): ReadonlyMap<string, string> =>
    new Map(
      tsv
        .split(/\r?\n/)
        .slice(1)
        .map((line) => line.split("\t"))
        .map(([, leg = "", runner = "", verdict = ""]) => [keyOf(leg, runner), verdict]),
    )
  const committed = read(committedTsv)
  const fresh = read(freshTsv)
  return EXPECTED.flatMap((key) => {
    const before = committed.get(key) ?? "absent"
    const after = fresh.get(key) ?? "absent"
    const [leg, runner] = key.split("@")
    return before === after ? [] : [`leg ${leg} on ${runner}: committed ${before}, measured ${after}`]
  })
}
