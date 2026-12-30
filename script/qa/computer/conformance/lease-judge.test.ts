import { describe, expect, test } from "bun:test"

import { type Cell, cellId, type CellResult, type SignalId, type SignalSummary } from "./catalog.ts"
import { buildReport } from "./report.ts"
import { type LeaseObservation, RUN_SCHEMA, runFileSchema, SIGNAL_IDS } from "./vocabulary.ts"

const background: Cell = {
  os: "fake",
  session: "headless",
  persona: "macos",
  toolkit: "native",
  action: "typeText",
  targeting: "ax",
  mode: "background",
  expect: { deliver: true },
  declares: [],
  oracle: { field: "value", equals: "hello" },
  basis: "lease judge test",
}

const foreground: Cell = {
  ...background,
  mode: "foreground",
  declares: ["key_focus", "window_raised", "activation", "typing"],
}

const catalog = [background, foreground]

function quiet(): Record<SignalId, SignalSummary> {
  const none: SignalSummary = { signal: "none", firstAt: null, count: 0 }
  return {
    key_focus: none,
    window_raised: none,
    typing: none,
    pointer: none,
    clipboard: none,
    space: none,
    dialog: none,
    activation: none,
  }
}

function happened(...ids: readonly SignalId[]): Record<SignalId, SignalSummary> {
  const journal = quiet()
  for (const id of ids) journal[id] = { signal: "happened", firstAt: 120, count: 1 }
  return journal
}

function delivered(cell: Cell, journal = quiet()): CellResult {
  return {
    id: cellId(cell),
    observed: { kind: "delivered" },
    oracle: { observed: cell.oracle.equals },
    durationMs: 40,
    journal,
  }
}

function originValues(): Record<SignalId, string> {
  return {
    key_focus: "focus-origin",
    window_raised: "raise-origin",
    typing: "typing-origin",
    pointer: "pointer-origin",
    clipboard: "clipboard-origin",
    space: "space-origin",
    dialog: "dialog-origin",
    activation: "activation-origin",
  }
}

function lease(mode: "foreground" | "background", displayVisible = true): LeaseObservation {
  return { mode, displayVisible, origin: originValues(), afterLease: originValues() }
}

function backgroundResult(): CellResult {
  return { ...delivered(background), lease: lease("background") }
}

function foregroundResult(): CellResult {
  return { ...delivered(foreground), lease: lease("foreground") }
}

function cleanRun(): CellResult[] {
  return [backgroundResult(), foregroundResult()]
}

describe("lease and off-Space conformance judge", () => {
  test("accepts a quiet background cell and a clean visible lease", () => {
    expect(buildReport(catalog, cleanRun()).problems).toEqual([])
  })

  test("rejects a foreground lease cell whose result carries no lease evidence", () => {
    expect(buildReport(catalog, [backgroundResult(), delivered(foreground)]).problems).toEqual([
      `cell ${cellId(foreground)}: foreground lease cell is missing lease evidence`,
    ])
  })

  test("accepts a background cell without lease evidence", () => {
    expect(buildReport(catalog, [delivered(background), foregroundResult()]).problems).toEqual([])
  })

  for (const [cell, observedMode] of [
    [foreground, "background"],
    [background, "foreground"],
  ] as const) {
    test(`rejects a ${cell.mode} cell whose lease ran in ${observedMode}`, () => {
      const row = { ...delivered(cell), lease: lease(observedMode) }
      const rows = cell.mode === "foreground" ? [backgroundResult(), row] : [row, foregroundResult()]
      expect(buildReport(catalog, rows).problems).toEqual([
        `cell ${cellId(cell)}: lease mode ${observedMode} does not match catalog mode ${cell.mode}`,
      ])
    })
  }

  test("rejects declared signals that happened during a hidden-display lease", () => {
    const hidden = {
      ...foregroundResult(),
      journal: happened("key_focus", "window_raised"),
      lease: lease("foreground", false),
    }
    expect(buildReport(catalog, [backgroundResult(), hidden]).problems).toEqual([
      `cell ${cellId(foreground)}: hidden-display lease had interference: key_focus,window_raised`,
    ])
  })

  test("accepts the same declared signals during a visible lease", () => {
    const visible = { ...foregroundResult(), journal: happened("key_focus", "window_raised") }
    expect(buildReport(catalog, [backgroundResult(), visible]).problems).toEqual([])
  })

  test("rejects a background cell that changed Space", () => {
    const changed = { ...backgroundResult(), journal: happened("space") }
    expect(buildReport(catalog, [changed, foregroundResult()]).problems).toEqual([
      `cell ${cellId(background)}: background cell changed Space`,
    ])
  })

  test("rejects a background Space change even when the catalog declares Space for it", () => {
    const declared: Cell = { ...background, declares: ["space"] }
    expect(buildReport([declared], [delivered(declared, happened("space"))]).problems).toEqual([
      `cell ${cellId(declared)}: background cell changed Space`,
    ])
  })

  for (const signal of SIGNAL_IDS) {
    test(`rejects a post-lease change of ${signal}`, () => {
      const before = lease("foreground")
      const drifted = { ...before, afterLease: { ...before.afterLease, [signal]: `${signal}-after` } }
      const row = { ...foregroundResult(), lease: drifted }
      expect(buildReport(catalog, [backgroundResult(), row]).problems).toEqual([
        `cell ${cellId(foreground)}: post-lease signals changed from origin: ${signal}`,
      ])
    })
  }
})

describe("a lease value nobody read", () => {
  for (const unread of ["unreadable", "unknown", ""]) {
    test(`is no proof that the desktop came back: ${JSON.stringify(unread)}`, () => {
      const before = lease("foreground")
      const blind = {
        ...before,
        origin: { ...before.origin, space: unread },
        afterLease: { ...before.afterLease, space: unread },
      }
      const row = { ...foregroundResult(), lease: blind }
      expect(buildReport(catalog, [backgroundResult(), row]).problems).toEqual([
        `cell ${cellId(foreground)}: lease signals were not read: space`,
      ])
    })
  }
})

describe("lease observation schema", () => {
  const valid = lease("background")
  const missingSpace = Object.fromEntries(
    SIGNAL_IDS.filter((signal) => signal !== "space").map((signal) => [signal, `${signal}-origin`]),
  )
  const runFile = (leaseValue: unknown) => ({
    schema: RUN_SCHEMA,
    driver: "engine" as const,
    os: "fake" as const,
    session: "headless",
    results: [{ ...delivered(background), lease: leaseValue }],
  })

  test("accepts a complete lease observation in a run file", () => {
    expect(runFileSchema.safeParse(runFile(valid)).success).toBe(true)
  })

  test("requires every signal in both origin and afterLease", () => {
    expect(runFileSchema.safeParse(runFile({ ...valid, origin: missingSpace })).success).toBe(false)
    expect(runFileSchema.safeParse(runFile({ ...valid, afterLease: missingSpace })).success).toBe(false)
  })

  test("rejects an unknown lease mode and a non-boolean display visibility", () => {
    expect(runFileSchema.safeParse(runFile({ ...valid, mode: "sideways" })).success).toBe(false)
    expect(runFileSchema.safeParse(runFile({ ...valid, displayVisible: "yes" })).success).toBe(false)
  })
})
