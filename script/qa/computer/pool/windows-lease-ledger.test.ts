import { describe, expect, test } from "bun:test"

import { compareLeaseLedgers, leaseLedgerRows, leaseLedgerTsv, validateLeaseLedger } from "./windows-lease-ledger.ts"

const hooks = (runner: string, processArch: string, image: string) => ({
  leg: "ll-hooks",
  runner,
  processArch,
  image,
  hooks: { keyboard: true, mouse: true },
  tagged: { hookSeen: true, fixtureGot: true },
  person: { hookSeen: true, extraInfo: 0, swallowed: true, fixtureGot: false, fixtureForeground: true },
  mouse: { hookSeen: true, swallowed: true, pointerMoved: false },
})

const at = "2026-12-12T00:00:00.000Z"

describe("lease ledger", () => {
  test("#given facts from both runners #then one row per leg and runner, judged on that runner's facts only", () => {
    const rows = leaseLedgerRows(
      [hooks("windows-latest", "X64", "win25-1"), hooks("windows-11-arm", "X64", "win11-arm-1")],
      at,
    )
    const row = (runner: string) => rows.find((r) => r.leg === "ll-hooks" && r.runner === runner)
    expect(rows).toHaveLength(8)
    expect(row("windows-latest")?.verdict).toBe("CONFIRMS")
    expect(row("windows-latest")?.host).toContain("win25-1")
    // the ARM64 facts came from an emulated x64 probe, so that row cannot borrow the x64 verdict
    expect(row("windows-11-arm")?.verdict).toBe("UNMEASURED")
  })

  test("#given no facts for a runner #then its rows are UNMEASURED and the ledger still validates", () => {
    const tsv = leaseLedgerTsv(leaseLedgerRows([hooks("windows-latest", "X64", "win25-1")], at))
    expect(validateLeaseLedger(tsv)).toEqual([])
    expect(tsv).toContain("windows-11-arm\tUNMEASURED")
  })

  test("#given a verdict that moved on one runner #then compare names that leg and runner only", () => {
    const committed = leaseLedgerTsv(leaseLedgerRows([hooks("windows-latest", "X64", "a")], at))
    const freshFacts = { ...hooks("windows-latest", "X64", "b"), person: { hookSeen: false, fixtureForeground: true } }
    const fresh = leaseLedgerTsv(leaseLedgerRows([freshFacts], at))
    expect(compareLeaseLedgers(committed, fresh)).toEqual([
      "leg ll-hooks on windows-latest: committed CONFIRMS, measured CONTRADICTS",
    ])
  })

  test("#given a row with an unknown runner #then validation fails", () => {
    const tsv = leaseLedgerTsv(leaseLedgerRows([], at)).replace("windows-latest", "windows-2019")
    expect(validateLeaseLedger(tsv).length).toBeGreaterThan(0)
  })
})
