import { describe, expect, test } from "bun:test"

import { judgeSelfTest, type Trial } from "./selftest-judge.ts"
import { SIGNALS, type SentinelSummary, type Signal } from "./summary.ts"

function signalOf(happened: boolean): SentinelSummary["signals"][Signal] {
  return happened ? { signal: "happened", firstAt: 10, count: 1 } : { signal: "none", firstAt: null, count: 0 }
}

function signalsWith(happened: Signal | null): SentinelSummary["signals"] {
  return {
    key_focus: signalOf(happened === "key_focus"),
    window_raised: signalOf(happened === "window_raised"),
    typing: signalOf(happened === "typing"),
    pointer: signalOf(happened === "pointer"),
    clipboard: signalOf(happened === "clipboard"),
    space: signalOf(happened === "space"),
    dialog: signalOf(happened === "dialog"),
    activation: signalOf(happened === "activation"),
  }
}

function perfect(): Trial[] {
  return [
    { plant: null, summary: { signals: signalsWith(null), faults: [] } },
    ...SIGNALS.map((signal): Trial => ({ plant: signal, summary: { signals: signalsWith(signal), faults: [] } })),
  ]
}

const control: SentinelSummary = { signals: signalsWith("pointer"), faults: [] }

describe("hidden-display Space-change sentinel control", () => {
  test("fails when a hidden display changes Space but the script reports PASS", () => {
    const result = judgeSelfTest(perfect(), control, {
      displayVisible: false,
      originSpace: "space-1",
      finalSpace: "space-2",
      reportedPass: true,
    })
    expect(result.lines).toContain("SENTINEL_OFF_SPACE hidden-display Space change was reported PASS")
    expect(result.exitCode).toBe(1)
  })

  test("accepts a hidden-display Space change the script itself reports as not passing", () => {
    const result = judgeSelfTest(perfect(), control, {
      displayVisible: false,
      originSpace: "space-1",
      finalSpace: "space-2",
      reportedPass: false,
    })
    expect(result.exitCode).toBe(0)
  })

  // A control that never hid the display or never changed the Space shows nothing, whatever it reported.
  test.each([
    ["the display stayed visible", { displayVisible: true, originSpace: "space-1", finalSpace: "space-2" }],
    ["the Space did not change", { displayVisible: false, originSpace: "space-1", finalSpace: "space-1" }],
    ["a Space was not read", { displayVisible: false, originSpace: "space-1", finalSpace: "unknown" }],
  ])("fails a control that proves nothing: %s", (_why, facts) => {
    for (const reportedPass of [true, false]) {
      const result = judgeSelfTest(perfect(), control, { ...facts, reportedPass })
      expect(result.lines).toContain("SENTINEL_OFF_SPACE control=void")
      expect(result.exitCode).toBe(1)
    }
  })

  test("reports a missing hidden-display control without failing today's callers", () => {
    const result = judgeSelfTest(perfect(), control)
    expect(result.lines).toContain("SENTINEL_OFF_SPACE control=missing")
    expect(result.exitCode).toBe(0)
  })

  test("does not report the control as missing when it is supplied", () => {
    const result = judgeSelfTest(perfect(), control, {
      displayVisible: false,
      originSpace: "space-1",
      finalSpace: "space-2",
      reportedPass: false,
    })
    expect(result.lines).not.toContain("SENTINEL_OFF_SPACE control=missing")
    expect(result.exitCode).toBe(0)
  })
})
