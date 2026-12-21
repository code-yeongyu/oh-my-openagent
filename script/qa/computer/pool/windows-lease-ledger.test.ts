import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Facts, Verdict } from "./windows-full-verdicts.ts"
import { compareLeaseLedgers, compareLeaseRun, gradeLease, validateLeaseLedger } from "./windows-lease-ledger.ts"

const foreground = {
  leg: "foreground-acquire",
  originSet: true,
  methods: [{ name: "plain", landed: true, ms: 12 }],
  restore: { foregroundIsOrigin: true, pointerDeltaPx: 1 },
}
const person = {
  sent: 2,
  fixtureForeground: true,
  hookSeen: true,
  extraInfo: 0,
  injectedFlag: true,
  swallowed: true,
  fixtureGot: false,
}
const hooks = {
  leg: "ll-hooks",
  fixtureForeground: true,
  hooks: { keyboard: true, mouse: true },
  person,
  tagged: { hookSeen: true, dropped: false, fixtureGot: true },
  mouse: { sent: 1, hookSeen: true, swallowed: true, pointerMoved: false },
}
const gdi = { route: "gdi", control: 0.8, flagged: 0.02 }
const wgc = { route: "wgc", control: 1, flagged: 0, toolArch: "X64" }
const capture = {
  leg: "capture-exclusion",
  affinity: { setOk: true, readback: 17 },
  preAffinity: { flagged: 0.95, control: 0.95 },
  routes: [gdi, wgc],
}
const captureWithoutPreAffinity = { leg: capture.leg, affinity: capture.affinity, routes: capture.routes }
const desktop = {
  leg: "virtual-desktop",
  originDesktop: "a",
  targetDesktop: "b",
  before: { originOnCurrent: true, targetOnCurrent: false },
  enter: { foregroundIsTarget: true, targetOnCurrent: true },
  restore: { foregroundIsOrigin: true, originOnCurrent: true },
}
const x64 = "windows-latest"
const arm = "windows-11-arm"
function line(f: Facts, run: number, runner = x64) {
  const arch = runner === arm ? "ARM64" : "AMD64"
  return JSON.stringify({ runner, run, arch, processArch: arch, image: "synthetic", inputDesktop: "Default", ...f })
}
function twice(f: Facts, runner = x64) {
  return [line(f, 1, runner), line(f, 2, runner)].join("\n")
}
function verdict(tsv: string, leg: unknown, runner = x64) {
  return tsv
    .split("\n")
    .map((row) => row.split("\t"))
    .find((c) => c[1] === leg && c[2] === runner)?.[3]
}
function measuredLedger() {
  return gradeLease(
    new Map(
      [x64, arm].map((runner) => {
        const toolArch = runner === arm ? "Arm64" : "X64"
        const legs = [foreground, hooks, { ...capture, routes: [gdi, { ...wgc, toolArch }] }, desktop]
        return [runner, legs.map((leg) => twice(leg, runner)).join("\n")]
      }),
    ),
  )
}
const leaseScript = fileURLToPath(new URL("./windows-lease-ledger.ts", import.meta.url))
function runCompare(baseline: string, fresh: string) {
  return spawnSync(process.execPath, [leaseScript, "compare", baseline, fresh], { encoding: "utf8" })
}

describe("#given synthetic Windows lease observations only", () => {
  test("#when both labels have two native-shaped observations #then grade eight independent rows", () => {
    const ledger = measuredLedger()
    expect(validateLeaseLedger(ledger)).toEqual([])
    for (const runner of [x64, arm]) {
      for (const leg of [foreground, hooks, capture, desktop]) expect(verdict(ledger, leg.leg, runner)).toBe("CONFIRMS")
    }
  })

  const cases: [string, Facts, Verdict][] = [
    ["wrong CPU", { ...foreground, arch: "ARM64" }, "UNMEASURED"],
    [
      "failed foreground restore",
      { ...foreground, restore: { ...foreground.restore, foregroundIsOrigin: false } },
      "CONTRADICTS",
    ],
    [
      "every attempt refused",
      { ...foreground, methods: ["plain", "alt-tap", "attach"].map((name) => ({ name, landed: false, ms: -1 })) },
      "CONTRADICTS",
    ],
    ["missing origin", { ...foreground, originSet: false }, "UNMEASURED"],
    ["missing attempts", { ...foreground, methods: [] }, "UNMEASURED"],
    ["pointer drift", { ...foreground, restore: { ...foreground.restore, pointerDeltaPx: 2 } }, "CONTRADICTS"],
    ["no tagged delivery", { ...hooks, tagged: { ...hooks.tagged, fixtureGot: false } }, "UNMEASURED"],
    ["wrong tag", { ...hooks, person: { ...person, extraInfo: 1 } }, "UNMEASURED"],
    ["failed send", { ...hooks, person: { ...person, sent: 0 } }, "UNMEASURED"],
    ["blind hook", { ...hooks, person: { ...person, hookSeen: false } }, "CONTRADICTS"],
    ["seen but not dropped", { ...hooks, person: { ...person, swallowed: false } }, "CONTRADICTS"],
    ["key reached fixture", { ...hooks, person: { ...person, fixtureGot: true } }, "CONTRADICTS"],
    ["missing key read", { ...hooks, person: { ...person, fixtureGot: null } }, "UNMEASURED"],
    ["move not dropped", { ...hooks, mouse: { ...hooks.mouse, swallowed: false } }, "CONTRADICTS"],
    ["failed route", { ...capture, routes: [gdi, { ...wgc, error: "read failed" }] }, "UNMEASURED"],
    ["duplicate route", { ...capture, routes: [wgc, wgc] }, "UNMEASURED"],
    ["blank frame", { ...capture, routes: [gdi, { ...wgc, control: 0 }] }, "UNMEASURED"],
    ["missing route", { ...capture, routes: [gdi] }, "UNMEASURED"],
    ["invalid sample", { ...capture, routes: [{ ...gdi, flagged: -1 }, wgc] }, "UNMEASURED"],
    ["unrendered flagged window", { ...capture, preAffinity: { flagged: 0.12, control: 0.95 } }, "UNMEASURED"],
    ["missing pre-affinity capture", captureWithoutPreAffinity, "UNMEASURED"],
    ["invisible control before affinity", { ...capture, preAffinity: { flagged: 0.95, control: 0.3 } }, "UNMEASURED"],
    ["invalid pre-affinity sample", { ...capture, preAffinity: { flagged: -0.1, control: 0.95 } }, "UNMEASURED"],
    ["leaked overlay", { ...capture, routes: [gdi, { ...wgc, flagged: 0.03 }] }, "CONTRADICTS"],
    ["wrong affinity", { ...capture, affinity: { setOk: true, readback: 1 } }, "CONTRADICTS"],
    ["same desktop", { ...desktop, targetDesktop: "a" }, "UNMEASURED"],
    ["missing placement", { ...desktop, before: { originOnCurrent: true } }, "UNMEASURED"],
    ["no visit", { ...desktop, enter: { ...desktop.enter, targetOnCurrent: false } }, "CONTRADICTS"],
    ["no restore", { ...desktop, restore: { ...desktop.restore, foregroundIsOrigin: false } }, "CONTRADICTS"],
    ["probe error", { ...desktop, error: "failed read" }, "UNMEASURED"],
  ]
  test.each(cases)("#when %s #then require the controlled verdict", (_, f, expected) => {
    expect(verdict(gradeLease(new Map([[x64, twice(f)]])), f.leg)).toBe(expected)
  })

  test("#when repeats disagree, are missing or emulated #then never borrow a positive from another row", () => {
    const ledger = gradeLease(
      new Map([
        [
          x64,
          [line(hooks, 1), line({ ...hooks, person: { ...person, swallowed: false } }, 2), line(desktop, 1)].join("\n"),
        ],
        [arm, [twice(hooks, arm), twice({ ...desktop, processArch: "AMD64" }, arm), twice(capture, arm)].join("\n")],
      ]),
    )
    expect(verdict(ledger, hooks.leg)).toBe("UNMEASURED")
    expect(verdict(ledger, hooks.leg, arm)).toBe("CONFIRMS")
    expect(verdict(ledger, desktop.leg)).toBe("UNMEASURED")
    expect(verdict(ledger, desktop.leg, arm)).toBe("UNMEASURED")
    expect(verdict(ledger, capture.leg, arm)).toBe("UNMEASURED")
  })

  test("#when facts are malformed, duplicated or mislabeled #then reject the file", () => {
    for (const text of ["{", twice(hooks, arm), line(hooks, 3), `${twice(hooks)}\n${line(hooks, 1)}`])
      expect(() => gradeLease(new Map([[x64, text]]))).toThrow(/invalid|duplicate/)
  })

  test("#when comparing ledgers #then enforce schema on both sides and detect verdict drift by label", () => {
    const baseline = readFileSync(new URL("../probes/hosted-windows-live/lease.tsv", import.meta.url), "utf8")
    expect(validateLeaseLedger(baseline)).toEqual([])
    const ledger = gradeLease(new Map([[arm, twice(hooks, arm)]]))
    const changed = ledger.replace("CONFIRMS", "CONTRADICTS")
    expect(compareLeaseLedgers(ledger, changed)).toEqual([
      "leg ll-hooks on windows-11-arm: committed CONFIRMS, measured CONTRADICTS",
    ])
    const rows = ledger.trimEnd().split("\n")
    expect(compareLeaseLedgers(ledger, [rows[0], ...rows.slice(1).reverse()].join("\n"))).toEqual([])
    for (const bad of [ledger.replace("CONFIRMS", "PASS"), ledger + rows[1], rows.slice(0, -1).join("\n")]) {
      expect(compareLeaseLedgers(bad, ledger).length).toBeGreaterThan(0)
      expect(compareLeaseLedgers(ledger, bad).length).toBeGreaterThan(0)
    }
  })

  test("#when comparing the committed baseline #then a complete measured run promotes and incomplete rows fail", () => {
    const baselinePath = fileURLToPath(new URL("../probes/hosted-windows-live/lease.tsv", import.meta.url))
    const baseline = readFileSync(baselinePath, "utf8")
    expect(gradeLease(new Map())).toBe(baseline.replace(/\r\n/g, "\n"))
    const fresh = measuredLedger()
    expect(compareLeaseRun(baseline, fresh)).toEqual({
      errors: [],
      promotions: [
        "promote leg foreground-acquire on windows-latest: UNMEASURED -> CONFIRMS",
        "promote leg ll-hooks on windows-latest: UNMEASURED -> CONFIRMS",
        "promote leg capture-exclusion on windows-latest: UNMEASURED -> CONFIRMS",
        "promote leg virtual-desktop on windows-latest: UNMEASURED -> CONFIRMS",
        "promote leg foreground-acquire on windows-11-arm: UNMEASURED -> CONFIRMS",
        "promote leg ll-hooks on windows-11-arm: UNMEASURED -> CONFIRMS",
        "promote leg capture-exclusion on windows-11-arm: UNMEASURED -> CONFIRMS",
        "promote leg virtual-desktop on windows-11-arm: UNMEASURED -> CONFIRMS",
      ],
    })
    expect(compareLeaseRun(baseline.replace(/\r?\n/g, "\r\n"), fresh)).toEqual(compareLeaseRun(baseline, fresh))
    const partial = compareLeaseRun(baseline, gradeLease(new Map([[arm, twice(hooks, arm)]])))
    expect(partial.errors).toContain("incomplete lease measurements: leg foreground-acquire on windows-latest")
    expect(partial.errors).toHaveLength(7)
    expect(partial.promotions).toEqual(["promote leg ll-hooks on windows-11-arm: UNMEASURED -> CONFIRMS"])

    const dir = mkdtempSync(join(tmpdir(), "omo-lease-compare-"))
    try {
      const completePath = join(dir, "complete.tsv")
      const incompletePath = join(dir, "incomplete.tsv")
      const driftPath = join(dir, "drift.tsv")
      writeFileSync(completePath, fresh)
      writeFileSync(incompletePath, gradeLease(new Map()))
      writeFileSync(driftPath, fresh.replace("CONFIRMS", "CONTRADICTS"))

      const promoted = runCompare(baselinePath, completePath)
      expect(promoted.status).toBe(0)
      expect(promoted.stdout).toContain("promote leg foreground-acquire on windows-latest: UNMEASURED -> CONFIRMS")
      expect(promoted.stdout).toContain(
        "update script/qa/computer/probes/hosted-windows-live/lease.tsv with the fresh measured ledger",
      )
      expect(promoted.stderr).toBe("")

      const missing = runCompare(baselinePath, incompletePath)
      expect(missing.status).toBe(1)
      expect(missing.stderr).toContain("incomplete lease measurements: leg foreground-acquire on windows-latest")

      const drifted = runCompare(completePath, driftPath)
      expect(drifted.status).toBe(1)
      expect(drifted.stderr).toContain(
        "leg foreground-acquire on windows-latest: committed CONFIRMS, measured CONTRADICTS",
      )

      const unchanged = runCompare(completePath, completePath)
      expect(unchanged.status).toBe(0)
      expect(unchanged.stdout).toContain("lease ledger compare: 8 rows")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
