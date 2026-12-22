import { afterAll, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { SIGNAL_IDS } from "../conformance/vocabulary.ts"
import type { ScenarioOutcome, ScenarioReceipt } from "./live-set.ts"
import { ledgerVerdicts } from "./windows-full-ledger.ts"
import { RUNNERS, type Runner, summarizeWindows, WINDOWS_LEGS, type WindowsLeg } from "./windows-live-set.ts"

const REPO_ROOT = resolve(import.meta.dir, "../../../..")
const root = mkdtempSync(join(tmpdir(), "windows-live-set-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const SHA = "0123456789abcdef0123456789abcdef01234567"
const UNCARRIED = ["lock", "disconnect", "secure-desktop"]

const PASS: ScenarioOutcome = { kind: "pass", oracle: "o", refusalLeg: "r" }

function receipt(leg: WindowsLeg, runner: Runner): ScenarioReceipt {
  const reason = leg.owed?.[runner]
  const outcome: ScenarioOutcome = reason === undefined ? PASS : { kind: "owed", reason }
  return { scenario: leg.leg, route: "none", durationMs: 1, hostLoad: 0, outcome }
}

const receipts = (runner: Runner) => WINDOWS_LEGS.map((leg) => receipt(leg, runner))
const swap = (runner: Runner, leg: string, outcome: ScenarioOutcome) =>
  receipts(runner).map((row) => (row.scenario === leg ? { ...row, outcome } : row))

describe("windows set aggregation", () => {
  test("legs the runner cannot carry are owed with their reason and never counted as passes", () => {
    const { lines, exitCode } = summarizeWindows("x64", receipts("x64"), 4)
    const set = lines.at(-1) ?? ""
    expect(exitCode).toBe(0)
    expect(set).toStartWith(`SET windows/x64 pass=${WINDOWS_LEGS.length - UNCARRIED.length} fail=0 `)
    expect(set).toContain(` owed=${UNCARRIED.length} `)
    for (const leg of UNCARRIED)
      expect(lines.find((line) => line.startsWith(`SCENARIO ${leg} `))).toMatch(/ OWED reason=\S/)
  })

  const otherwise: readonly ScenarioOutcome[] = [
    PASS,
    { kind: "fail", detail: "d" },
    { kind: "blocked", reason: "b" },
    { kind: "owed", reason: " " },
  ]
  for (const runner of ["x64", "arm64"] as const)
    for (const leg of UNCARRIED)
      for (const outcome of otherwise)
        test(`${leg} on ${runner} counted as ${outcome.kind}${outcome.kind === "owed" ? " without a reason" : ""} is refused`, () => {
          const { lines, exitCode } = summarizeWindows(runner, swap(runner, leg, outcome), 4)
          expect(exitCode).toBe(1)
          expect(lines.filter((line) => line.startsWith("SET "))).toEqual([])
          expect(lines.join("\n")).toContain(`REFUSED windows/${runner} ${leg}`)
        })

  test("a leg the runner carries cannot be written off as owed or blocked", () => {
    for (const outcome of [
      { kind: "owed", reason: "later" },
      { kind: "blocked", reason: "later" },
    ] as const)
      expect(summarizeWindows("arm64", swap("arm64", "presence", outcome), 4).exitCode).toBe(1)
  })

  test("a missing, a repeated and an unknown leg are refused", () => {
    const all = receipts("x64")
    const [first] = all
    if (first === undefined) throw new Error("no legs")
    for (const rows of [all.slice(1), [...all, first], [...all, { ...first, scenario: "other" }]])
      expect(summarizeWindows("x64", rows, 4).exitCode).toBe(1)
  })

  test("the owed session legs are the ones the measured ledger says the runner cannot carry", () => {
    const tsv = readFileSync(
      join(REPO_ROOT, "crates/omo-computer-backend-win32/probes/hosted-windows-live.tsv"),
      "utf8",
    )
    const verdicts = Object.entries(ledgerVerdicts(tsv))
    const contradicted = verdicts.filter(([, verdict]) => verdict !== "CONFIRMS").map(([leg]) => leg)
    expect(WINDOWS_LEGS.filter((leg) => leg.owed?.x64 !== undefined).map((leg) => leg.leg)).toEqual(contradicted)
  })
})

type Change = { readonly record?: Record<string, unknown>; readonly log?: string }

const signals = (value: string) => Object.fromEntries(SIGNAL_IDS.map((id) => [id, value]))
const unread = Object.fromEntries(SIGNAL_IDS.map((id) => [id, { signal: "not_observed", firstAt: null, count: 0 }]))
const CELLS = [
  { id: "windows/console/native/click/px/foreground", oracle: { observed: 1 } },
  { id: "windows/console/native/typeText/px/foreground", oracle: { observed: "conformance" } },
].map((cell) => ({
  ...cell,
  observed: { kind: "delivered" },
  durationMs: 5,
  observerUnavailable: "no windows recorder",
  lease: { mode: "foreground", displayVisible: true, origin: signals("a"), afterLease: signals("a") },
  journal: unread,
}))
const cellRows = (cells: readonly unknown[]) => cells.map((cell) => `CELL ${JSON.stringify(cell)}\r\n`).join("")
const transcript = (name: string, rows = "") =>
  `running 1 test\r\n${rows}test ${name} ... ok\r\n\r\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 3 filtered out; finished in 0.10s\r\n`

const ELEVATED = {
  leg: "elevated",
  workerLabel: "S-1-16-8192",
  fixtureLabel: "S-1-16-12288",
  controlLabel: "S-1-16-12288",
  control: { postLanded: true },
  medium: { postOk: false },
}
const MIXED = {
  leg: "mixed-dpi",
  install: { downloadOk: true, certOk: true, deviceOk: true, driverOk: true },
  awareness: 2,
  monitors: [
    { primary: true, dpi: 96 },
    { primary: false, dpi: 144 },
  ],
}

function logOf(leg: WindowsLeg): string {
  switch (leg.proof.kind) {
    case "probe":
      return `${JSON.stringify(leg.leg === "elevated" ? ELEVATED : MIXED)}\n`
    case "test":
      return transcript(leg.proof.test, leg.proof.cells === undefined ? "" : cellRows(CELLS))
    case "none":
      return ""
  }
}

function writeRun(changes: Readonly<Record<string, Change | "absent">> = {}): string {
  const dir = mkdtempSync(join(root, "run-"))
  for (const runner of ["x64", "arm64"] as const)
    for (const leg of WINDOWS_LEGS) {
      const change = changes[`${runner}/${leg.leg}`]
      if (change === "absent" || (leg.owed?.[runner] !== undefined && change === undefined)) continue
      const at = join(dir, `windows-live-${runner}-${leg.leg}`)
      mkdirSync(at)
      const record = {
        leg: leg.leg,
        test: leg.proof.kind === "test" ? leg.proof.test : "-",
        runner: RUNNERS[runner].label,
        image: "win25-1",
        processor: RUNNERS[runner].processor,
        sha: SHA,
        exit: 0,
        durationMs: 40,
        load: [{ cores: 4, queue: 1, busy: 50 }],
        ...change?.record,
      }
      writeFileSync(join(at, `${leg.leg}.record.json`), JSON.stringify(record))
      writeFileSync(join(at, `${leg.leg}.log`), change?.log ?? logOf(leg))
    }
  return dir
}

function grade(dir: string) {
  const run = Bun.spawnSync(["bun", "script/qa/computer/windows.ts", "--legs", dir, "--sha", SHA], { cwd: REPO_ROOT })
  return { exitCode: run.exitCode, output: run.stdout.toString() + run.stderr.toString() }
}

describe.skipIf(process.platform === "win32")("windows live driver", () => {
  test("two whole runs print one SET line each, with load and p99", () => {
    const { exitCode, output } = grade(writeRun())
    expect(output).toContain("SET windows/x64 pass=14 fail=0 blocked=0 degraded=0 owed=3 ")
    expect(output).toContain("SET windows/arm64 pass=13 fail=0 blocked=0 degraded=0 owed=4 ")
    expect(output).toContain(" hostLoad=3 cores=4 p99Ms=40")
    expect(exitCode).toBe(0)
  })

  test("a leg run above the core count is degraded and one without a load sample is too", () => {
    const { output } = grade(
      writeRun({
        "x64/presence": { record: { load: [{ cores: 4, queue: 9, busy: 100 }] } },
        "x64/guard-key": { record: { load: [] } },
      }),
    )
    expect(output).toContain("SET windows/x64 pass=12 fail=0 blocked=0 degraded=2 ")
  })

  const lease = CELLS[0]?.lease
  const only = (cell: unknown) => ({
    log: transcript("cells::leased_cells_leave_the_desktop_as_it_was", cellRows([cell, CELLS[1]])),
  })
  const reds: readonly (readonly [string, string, Change | "absent", string])[] = [
    ["a leg that left no record", "arm64/presence", "absent", "UNMEASURED"],
    ["a leg that exited red", "x64/lease-press", { record: { exit: 101 } }, "exit 101"],
    ["a record of an emulated runner", "arm64/lease-press", { record: { processor: "X64" } }, "X64"],
    ["a record of another commit", "x64/lease-press", { record: { sha: "f".repeat(40) } }, "commit"],
    ["a record of another test", "x64/lease-press", { record: { test: "poster" } }, "poster"],
    ["a transcript in which no test ran", "x64/guard-key", { log: "running 0 tests\n" }, "exactly one"],
    [
      "a passing test that printed an unmeasured row",
      "x64/presence",
      {
        log: transcript(
          "the_lease_border_is_left_out_of_monitor_frames_and_lets_clicks_through",
          "UNMEASURED presence wgc-excluded no frame\n",
        ),
      },
      "UNMEASURED presence wgc-excluded",
    ],
    ["a probe without its boundary", "x64/elevated", { log: '{"leg":"elevated","error":"denied"}\n' }, "UNMEASURED"],
    [
      "a cell without lease evidence",
      "x64/lease-cells",
      only({ ...CELLS[0], lease: undefined }),
      "missing lease evidence",
    ],
    [
      "a cell whose desktop did not come back",
      "arm64/lease-cells",
      only({ ...CELLS[0], lease: { ...lease, afterLease: { ...signals("a"), pointer: "b" } } }),
      "post-lease signals changed from origin: pointer",
    ],
    [
      "a cell without the fixture's effect",
      "x64/lease-cells",
      only({ ...CELLS[0], oracle: { observed: 0 } }),
      "pressCount",
    ],
    [
      "a cell that was not printed",
      "x64/lease-cells",
      { log: transcript("cells::leased_cells_leave_the_desktop_as_it_was") },
      "missing cell",
    ],
    ["a malformed cell", "x64/lease-cells", only({ id: 1 }), "malformed CELL"],
    ["a record for a leg this runner cannot carry", "x64/lock", {}, "REFUSED windows/x64 lock"],
  ]
  for (const [name, leg, change, detail] of reds)
    test(`${name} makes the run red`, () => {
      const { exitCode, output } = grade(writeRun({ [leg]: change }))
      expect(output).toContain(detail)
      expect(exitCode).toBe(1)
    })
})

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected YAML object")
  return Object.fromEntries(Object.entries(value))
}

describe("windows live set workflow", () => {
  const text = readFileSync(join(REPO_ROOT, ".github/workflows/computer-live-windows-lease.yml"), "utf8")
  const jobs = record(record(Bun.YAML.parse(text))["jobs"])

  test("one switch runs every carried leg on both runners and the set waits for all of them", () => {
    const names = [...new Set(WINDOWS_LEGS.flatMap((leg) => (leg.proof.kind === "none" ? [] : [leg.job])))]
    expect(record(jobs["live-set"])["needs"]).toEqual(names)
    for (const name of names) {
      const job = record(jobs[name])
      expect(job["if"]).toContain("inputs.run_live_set")
      expect(record(record(job["strategy"])["matrix"])["include"]).toMatchObject([
        { runner: "windows-latest" },
        { runner: "windows-11-arm" },
      ])
    }
  })

  test("each carried leg is recorded by its job under its own test", () => {
    for (const leg of WINDOWS_LEGS) {
      if (leg.proof.kind === "none") continue
      const steps = record(jobs[leg.job])["steps"]
      const runs = Array.isArray(steps) ? steps.map((step) => String(record(step)["run"] ?? "")).join("\n") : ""
      const call =
        leg.proof.kind === "test"
          ? `${leg.leg} ${leg.proof.test.replace("guard::os::live_tests::", "")}`
          : `run_probe ${leg.leg}`
      expect(runs).toContain(call)
      expect(runs).toContain("windows-live-leg.sh")
    }
  })
})
