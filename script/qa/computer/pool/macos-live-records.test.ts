import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

import { CELL, greenRecords, SHA } from "./macos-live-fixture.ts"
import { receiptsOf, type RecordedRun, type RunEnd, transcriptPath, writeRecord } from "./macos-live-records.ts"
import { type RunName, SELF_TEST } from "./macos-live-set.ts"

const root = mkdtempSync(join(tmpdir(), "macos-live-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))

const change = (run: RunName, edit: (record: RecordedRun) => Partial<RecordedRun>): RecordedRun[] =>
  greenRecords("macos-15").map((record) => (record.run === run ? { ...record, ...edit(record) } : record))

const CUT: RunEnd = { kind: "cut", limitMs: 180_000, command: ["bun", "leg.ts", "background-click"] }

/** The legs that fail in `records`, each with why. */
const failures = (records: readonly RecordedRun[]): Record<string, string> =>
  Object.fromEntries(
    receiptsOf("macos-15", records, SHA).flatMap(({ scenario, outcome }) =>
      outcome.kind === "fail" ? [[scenario, outcome.detail]] : [],
    ),
  )

const said = (run: RunName, from: string, to: string): RecordedRun[] =>
  change(run, ({ transcript }) => {
    if (!transcript.includes(from)) throw new Error(`${run} never says ${from}`)
    return { transcript: transcript.replace(from, to) }
  })

const cell = (edit: object): RecordedRun[] =>
  said("lease-return", JSON.stringify(CELL), JSON.stringify({ ...CELL, ...edit }))

describe("what a recorded run has to show", () => {
  test("a green run fails nowhere", () => {
    expect(failures(greenRecords("macos-15"))).toEqual({})
  })

  test.each<[string, RunName, Partial<RecordedRun>, string]>([
    ["of another commit", "background-click", { sha: "b" }, `recorded at commit b, not ${SHA}`],
    ["that exited red", "background-click", { end: { kind: "exit", code: 1 } }, "exit 1"],
    [
      "cut at its limit",
      "background-click",
      { end: CUT },
      "cut at its limit of 180000 ms: bun leg.ts background-click",
    ],
    ["of an owed leg that exited red", "lease-space-visit", { end: { kind: "exit", code: 1 } }, "exit 1"],
  ])("a record %s fails its leg", (_what, run, edit, why) => {
    expect(failures(change(run, () => edit))).toEqual({ [run]: why })
  })

  test("a run that left no record, or two, fails its leg", () => {
    const green = greenRecords("macos-15")
    const own = green.filter((record) => record.run === "lease-escape")
    expect(failures(green.filter((record) => !own.includes(record)))).toEqual({
      "lease-escape": "UNMEASURED: it left no record",
    })
    expect(failures([...green, ...own])).toEqual({ "lease-escape": "recorded 2 times" })
  })

  test.each<[string, RunName, string, string, string]>([
    ["a faint frame", "off-space-capture", '"colour":0.92', '"colour":0.79', "fixture colour 0.79 is below 0.8"],
    [
      "a fixture in sight",
      "off-space-capture",
      '"other"',
      '"current"',
      "the fixture's placement was current, not other",
    ],
    [
      "a changed Space",
      "off-space-capture",
      '"spaceAfter":"3"',
      '"spaceAfter":"4"',
      "the current Space went from 3 to 4",
    ],
    ["a second delivery", "background-click", '"toggles":1', '"toggles":2', "the fixture counted 2 clicks, not one"],
    ["an empty display frame", "capture-helper", '"width":1024', '"width":0', "the display frame is 0x768"],
    ["a late return", "lease-escape", '"ms":180', '"ms":501', "the user was back after 501 ms, not within 500"],
    ["a leaked key", "lease-user-key", "false", "true", "the key that ended the lease reached the fixture"],
    [
      "a second visit",
      "lease-user-key",
      '["user",',
      '["user","target","user",',
      "the front went user,target,user,target,user, not user,target,user",
    ],
    ["no border", "lease-border", "9000", "400", "the lease added 390 border pixels"],
    ["a border that stays", "lease-border", '"after":10', '"after":9000', "8990 border pixels stayed after the lease"],
    ["a border that takes the front", "lease-border", '["user"]', '["user","other"]', "the front went user,other"],
    ["a slow Escape row", "input-guard", "ended_ms=99.2", "ended_ms=500.1", "lease-yield-escape: ended_ms=500.1"],
    ["an untimed Escape row", "input-guard", "ended_ms=99.2", "ended", "lease-yield-escape: ended_ms=missing"],
    ["a dead row", "input-guard", "PASS\tkey_ms", "FAIL\tkey_ms", "unguarded-control: FAIL key_ms=9.0"],
    [
      "a failed press",
      "ax-press-off-space",
      "no-token PASS",
      "no-token FAIL",
      "LEG ax-press-off-space-no-token FAIL pressCount=0->1 act=0",
    ],
    [
      "a lost mark",
      "cursor-glide",
      "glide-frames\tmacos-15\tCONFIRMS",
      "glide-frames\tmacos-15\tCONTRADICTS",
      "glide-frames reads CONTRADICTS",
    ],
    [
      "a delivery where a refusal is due",
      "lease-space-visit",
      '"SpaceUnsupported"',
      "null",
      "expected the refusal SpaceUnsupported, got a delivery: this runner carries the leg",
    ],
    [
      "another refusal",
      "background-click-off-space",
      '"BackgroundUnavailable"',
      '"Internal"',
      "expected the refusal BackgroundUnavailable, got Internal",
    ],
    [
      "an engine that clicks without consent",
      "shipped-engine-input",
      '"without":"StopPathUnavailable"',
      '"without":null',
      "without a consent file the click was answered as sent, not StopPathUnavailable",
    ],
    [
      "an engine that refuses although the user allows it",
      "shipped-engine-input",
      '"given":null',
      '"given":"StopPathUnavailable"',
      "with consent the click was answered StopPathUnavailable, not as sent",
    ],
    [
      "an engine that clicks after the withdrawal",
      "shipped-engine-input",
      '"withdrawn":"ControlRequired"',
      '"withdrawn":null',
      "after the withdrawal the click was answered as sent, not ControlRequired",
    ],
    [
      "a click that did not arrive",
      "shipped-engine-input",
      '"toggles":1',
      '"toggles":0',
      "the fixture counted 0 clicks, not one",
    ],
    [
      "an application that came forward",
      "background-open",
      "LEG launch-background PASS",
      "LEG launch-background FAIL",
      "LEG launch-background FAIL origin=100 target=200",
    ],
    [
      "an open without its control",
      "background-open",
      "LEG activating-control",
      "NOTHING",
      "0 results of activating-control, not one",
    ],
    ["a refused press", "engine-press", "null", '"AxUnsupported"', "the press was refused: AxUnsupported"],
    ["a press that did nothing", "engine-press", '"toggles":1', '"toggles":0', "the fixture counted 0 clicks, not one"],
    [
      "a click without a mark",
      "lease-cursor",
      '"during":62',
      '"during":21',
      "the click added 19 cursor pixels around it",
    ],
    ["a mark that stays", "lease-cursor", '"after":2', '"after":22', "20 cursor pixels stayed after the work"],
    [
      "a refusal that sent something",
      "background-click-off-space",
      '"toggles":0',
      '"toggles":1',
      "refused, and the fixture still counted 1 clicks",
    ],
  ])("%s fails its leg", (_what, run, from, to, why) => {
    expect(failures(said(run, from, to))).toEqual({ [run]: why })
  })

  test("a fact said twice, a lease that visits twice and a lost row each fail their leg", () => {
    const click = 'FACT background-click {"toggles":1}'
    expect(failures(said("background-click", click, `${click}\n${click}`))).toEqual({
      "background-click": "2 facts of background-click, not one",
    })
    expect(
      failures(said("lease-return", '["user","target","user"]', '["user","target","user","target","user"]')),
    ).toEqual({
      "lease-return": "the front went user,target,user,target,user, not user,target,user",
    })
    expect(Object.keys(failures(said("input-guard", "ROW\tguard-process-killed", "LOST")))).toEqual(["input-guard"])
    expect(failures(said("cursor-glide", "glide-stills\t", "panel-properties\t"))).toEqual({
      "cursor-glide": "glide-stills reads missing",
    })
  })

  test("a cadence the runner could judge is no longer owed", () => {
    expect(failures(said("cursor-glide", "UNMEASURED", "CONFIRMS"))).toEqual({
      "cursor-cadence": "glide-cadence reads CONFIRMS",
    })
  })

  const watched: RunName[] = [
    "off-space-capture",
    "capture-helper",
    "shipped-engine-input",
    "background-click",
    "background-click-off-space",
    "engine-press",
    "ax-press-off-space",
    "lease-space-visit",
    "cursor-glide",
  ]
  test.each(watched)("%s fails when the sentinel saw a disturbance or did not watch", (run) => {
    expect(Object.keys(failures(said(run, "verdict=clean", "verdict=disturbed")))).toEqual([run])
    expect(Object.keys(failures(said(run, "SENTINEL ", "NOTHING ")))).toEqual([run])
  })

  test("the leased cell needs its lease evidence, one click and an unchanged desktop", () => {
    const { lease, ...bare } = CELL
    const lost = said("lease-return", JSON.stringify(CELL), JSON.stringify(bare))
    const id = "cell macos/aqua/native/click/px/foreground:"
    expect(failures(lost)).toEqual({ "lease-return": `${id} foreground lease cell is missing lease evidence` })
    const moved = { ...lease, afterLease: { ...lease.afterLease, clipboard: "8" } }
    expect(failures(cell({ lease: moved }))).toEqual({
      "lease-return": `${id} post-lease signals changed from origin: clipboard`,
    })
    expect(Object.keys(failures(cell({ oracle: { observed: 2 } })))).toEqual(["lease-return"])
    expect(failures(said("lease-return", "CELL ", "NOTHING "))).toEqual({
      "lease-return": "missing cell macos/aqua/native/click/px/foreground",
    })
  })
})

describe("the self-test before the first leg", () => {
  const legs = (records: readonly RecordedRun[]) =>
    receiptsOf("macos-15", records, SHA).filter(({ outcome }) => outcome.kind === "pass").length

  test.each([
    "SENTINEL_SELFTEST signals=8 detected=8 null_false_positives=0",
    "SENTINEL_NEGATIVE_CONTROL pointer_warp_50px=detected",
    "SENTINEL_OFF_SPACE control=detected",
  ])("without '%s' the whole set fails", (line) => {
    const records = said(SELF_TEST, line, "")
    expect(legs(records)).toBe(0)
    expect(failures(records)["background-click"]).toBe("the sentinel self-test failed, so nothing here was watched")
  })

  test("a self-test that did not run, or not first, fails the whole set", () => {
    expect(legs(greenRecords("macos-15").filter((record) => record.run !== SELF_TEST))).toBe(0)
    const late = change("off-space-capture", () => ({ startedMs: 1 }))
    expect(failures(late)["background-click"]).toBe("a leg started before the sentinel self-test ended")
  })
})

describe("counting both images", () => {
  function count(records: readonly RecordedRun[]) {
    const dir = mkdtempSync(join(root, "run-"))
    for (const { transcript, ...record } of records) {
      const own = mkdtempSync(join(dir, `${record.image}-`))
      writeRecord(own, record)
      writeFileSync(transcriptPath(own, record.run), transcript)
    }
    const script = resolve(import.meta.dir, "../macos.ts")
    const done = Bun.spawnSync([process.execPath, script, "--legs", dir, "--sha", SHA])
    const lines = done.stdout.toString().split("\n")
    return { exitCode: done.exitCode, sets: lines.filter((line) => line.startsWith("SET ")), lines }
  }

  test("two whole runs print one SET line each and pass", () => {
    const { exitCode, sets } = count([...greenRecords("macos-15"), ...greenRecords("macos-26")])
    expect(sets.map((line) => line.split(" ").slice(0, 4).join(" "))).toEqual([
      "SET macos-15 pass=15 fail=0",
      "SET macos-26 pass=15 fail=0",
    ])
    expect(exitCode).toBe(0)
  })

  test("an image without records makes the run red", () => {
    const { exitCode, lines } = count(greenRecords("macos-15"))
    expect(lines).toContain("SCENARIO background-click route=none FAIL UNMEASURED: it left no record durationMs=0")
    expect(exitCode).toBe(1)
  })

  test("a command that was cut is named in the SET line and by every leg after it", () => {
    const names = greenRecords("macos-15").map((record) => record.run)
    const ran = change("background-click", () => ({ end: CUT })).slice(0, names.indexOf("background-click") + 1)
    const { exitCode, sets, lines } = count([...ran, ...greenRecords("macos-26")])
    expect(sets.map((line) => line.endsWith(" cut=background-click"))).toEqual([true, false])
    const why = "UNMEASURED: not run, because background-click was cut at its limit and ended the set"
    expect(lines).toContain(`SCENARIO lease-escape route=none FAIL ${why} durationMs=0`)
    expect(exitCode).toBe(1)
  })

  test("a load nobody read is degraded, never green", () => {
    const blind = [...greenRecords("macos-15"), ...greenRecords("macos-26")].map((record) => ({ ...record, load: [] }))
    const { exitCode, sets } = count(blind)
    expect(sets[0]).toStartWith("SET macos-15 pass=0 fail=0 blocked=0 degraded=15")
    expect(exitCode).toBe(3)
  })
})
