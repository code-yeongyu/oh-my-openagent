import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

import { placementReport } from "./windows-placement-report.ts"

test("P3 records four skipped hosted legs even when every synthetic trace matches", () => {
  // given
  const committed = readFileSync(new URL("./windows-placement-report.tsv", import.meta.url), "utf8")

  // when
  const report = placementReport()

  // then
  expect(report).toBe(committed.replaceAll("\r\n", "\n"))
  const [header, ...rows] = report.trimEnd().split("\n")
  expect(header).toBe("runner\tarch\tleg\thosted_run\tverdict\treason\tsynthetic_result")
  expect(rows).toEqual([
    "windows-latest\tx64\tforeground-acquire\tSKIPPED\tUNMEASURED\tsynthetic_only\tMATCH",
    "windows-latest\tx64\tvirtual-desktop\tSKIPPED\tUNMEASURED\tsynthetic_only\tMATCH",
    "windows-11-arm\tarm64\tforeground-acquire\tSKIPPED\tUNMEASURED\tsynthetic_only\tMATCH",
    "windows-11-arm\tarm64\tvirtual-desktop\tSKIPPED\tUNMEASURED\tsynthetic_only\tMATCH",
  ])
})

test("a missing architecture or leg stays visible and never borrows a sibling's trace", () => {
  // given
  const foreground = { before: "origin", enter: "target", restore: "target" } as const

  // when
  const report = placementReport({ arm64: { "foreground-acquire": { foreground } } })

  // then
  const rows = report.trimEnd().split("\n").slice(1)
  expect(rows.map((row) => row.split("\t").at(-1))).toEqual([
    "SKIPPED:missing_trace",
    "SKIPPED:missing_trace",
    "MISMATCH:foreground_restore",
    "SKIPPED:missing_trace",
  ])
})

const visit = { before: "origin", enter: "target", restore: "origin" } as const

for (const [scenario, foreground, desktop, expected] of [
  ["origin control fails", { ...visit, before: "target" }, visit, "SKIPPED:origin_not_foreground"],
  ["origin desktop not current", visit, { ...visit, before: "target" }, "SKIPPED:origin_not_current"],
  ["no second desktop", visit, { ...visit, before: "both" }, "SKIPPED:no_second_desktop"],
  ["no desktop observations", visit, null, "SKIPPED:incomplete_trace"],
  ["desktop read missing", visit, { ...visit, enter: null }, "SKIPPED:incomplete_trace"],
  ["foreground read missing", { ...visit, restore: null }, visit, "SKIPPED:incomplete_trace"],
  ["target never foreground", { ...visit, enter: "origin" }, visit, "MISMATCH:foreground_entry"],
  ["origin not restored", { ...visit, restore: "target" }, visit, "MISMATCH:foreground_restore"],
  ["desktop never visited", visit, { ...visit, enter: "origin" }, "MISMATCH:desktop_entry"],
  ["desktop not restored", visit, { ...visit, restore: "target" }, "MISMATCH:desktop_restore"],
] as const) {
  test(`virtual desktop fixture: ${scenario} leaves the hosted verdict unmeasured`, () => {
    // given
    const trace = { foreground, desktop }

    // when
    const report = placementReport({ x64: { "virtual-desktop": trace } })

    // then
    expect(report.split("\n")).toContain(
      `windows-latest\tx64\tvirtual-desktop\tSKIPPED\tUNMEASURED\tsynthetic_only\t${expected}`,
    )
  })
}
