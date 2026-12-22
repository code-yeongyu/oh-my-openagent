import { describe, expect, test } from "bun:test"

import type { ScenarioReceipt } from "./live-set.ts"
import { greenRecords, SHA } from "./macos-live-fixture.ts"
import { receiptsOf } from "./macos-live-records.ts"
import { summarizeMacos } from "./macos-live-set.ts"

const receipts = (): ScenarioReceipt[] => receiptsOf("macos-26", greenRecords("macos-26"), SHA)
const count = (rows: readonly unknown[]) => summarizeMacos("macos-26", rows, 3)

const withOutcome = (leg: string, outcome: unknown): unknown[] =>
  receipts().map((row) => (row.scenario === leg ? { ...row, outcome } : row))

/** Refused rows leave no SET line, so nobody can read a count that hides one. */
function expectRefused(rows: readonly unknown[], line: string): void {
  const { lines, exitCode } = count(rows)
  expect(lines).toContain(line)
  expect(lines.filter((candidate) => candidate.startsWith("SET "))).toEqual([])
  expect(exitCode).toBe(1)
}

describe("the macOS live set's count", () => {
  test("a whole run prints one SET line that keeps owed legs apart from passes", () => {
    const { lines, exitCode } = count(receipts())
    expect(lines.filter((line) => line.startsWith("SET "))).toEqual([
      "SET macos-26 pass=15 fail=0 blocked=0 degraded=0 owed=3 hostLoad=1.5 cores=3 p99Ms=900",
    ])
    expect(exitCode).toBe(0)
  })

  test("a missing leg is refused", () => {
    expectRefused(
      receipts().filter((row) => row.scenario !== "lease-escape"),
      "REFUSED macos-26 lease-escape has 0 receipts, not one",
    )
  })

  test("a duplicated leg is refused", () => {
    const rows = receipts()
    expectRefused(
      [...rows, ...rows.filter((row) => row.scenario === "background-click")],
      "REFUSED macos-26 background-click has 2 receipts, not one",
    )
  })

  test("an unknown state is refused", () => {
    const { lines, exitCode } = count(withOutcome("cursor-glide", { kind: "skipped", reason: "later" }))
    expect(lines).toContain("REFUSED macos-26 cursor-glide has 0 receipts, not one")
    expect(lines.some((line) => line.startsWith("REFUSED macos-26 malformed receipt: "))).toBe(true)
    expect(lines.filter((line) => line.startsWith("SET "))).toEqual([])
    expect(exitCode).toBe(1)
  })

  test("an owed leg without a reason is refused", () => {
    expectRefused(
      withOutcome("lease-space-visit", { kind: "owed", reason: "  " }),
      "REFUSED macos-26 lease-space-visit is owed without a reason",
    )
  })

  test.each(receipts().flatMap((row) => (row.outcome.kind === "owed" ? [row.scenario] : [])))(
    "%s is owed, and counting it as a pass is refused",
    (leg) => {
      expectRefused(
        withOutcome(leg, { kind: "pass", oracle: "none", refusalLeg: "none" }),
        `REFUSED macos-26 ${leg} was counted as pass, and it is owed`,
      )
    },
  )

  test("a leg this runner carries cannot be written off, and a leg nobody declared is refused", () => {
    expectRefused(
      withOutcome("background-click", { kind: "owed", reason: "later" }),
      "REFUSED macos-26 background-click was counted as owed, and this runner carries it",
    )
    expectRefused(
      withOutcome("background-click", { kind: "blocked", reason: "later" }),
      "REFUSED macos-26 background-click was counted as blocked; a leg passes, fails or is owed",
    )
    const [first] = receipts()
    expectRefused([...receipts(), { ...first, scenario: "extra" }], "REFUSED macos-26 extra is not a leg")
  })
})
