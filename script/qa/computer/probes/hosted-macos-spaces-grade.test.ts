import { describe, expect, test } from "bun:test"
import { formatRow, LEDGER_HEADER } from "./hosted-macos-live-ledger.ts"
import {
  compareLedgers,
  gradeSpaces,
  type Observations,
  SPACE_ROWS,
  type SpaceRow,
} from "./hosted-macos-spaces-grade.ts"

const DESKTOP = 1
const PERSON_SPACE = 9
const goodFrame = { kind: "frame", fixtureColorFraction: 0.88, note: "frame" } as const
const offSpace = { targetOnScreen: false, active: PERSON_SPACE, target: [DESKTOP] }

function measured(): Observations {
  return {
    before: {
      spaces: { active: DESKTOP, target: [DESKTOP], person: null, displayCurrent: [DESKTOP], note: "before" },
      targetOnScreen: true,
      hw: goodFrame,
      sck: goodFrame,
      axWindows: { kind: "read", contains: true, count: 1, note: "on" },
      axPress: { kind: "pressed", lookup: "axwindows", toggles: 1, note: "on" },
    },
    person: { started: true, enteredFullScreen: true, note: "entered" },
    after: {
      spaces: {
        active: PERSON_SPACE,
        target: [DESKTOP],
        person: [PERSON_SPACE],
        displayCurrent: [PERSON_SPACE],
        note: "after",
      },
      targetOnScreen: false,
      personOnScreen: true,
      hw: { result: goodFrame, around: { before: offSpace, after: offSpace } },
      sck: { result: goodFrame, around: { before: offSpace, after: offSpace } },
      axWindows: {
        result: { kind: "read", contains: true, count: 1, note: "off" },
        around: { before: offSpace, after: offSpace },
      },
      axPress: {
        result: { kind: "pressed", lookup: "token", toggles: 1, note: "off" },
        around: { before: offSpace, after: offSpace },
      },
      visit: {
        kind: "tried",
        before: offSpace,
        method: "NSRunningApplication.activate",
        switched: true,
        returned: true,
        note: "visit",
      },
    },
  }
}

function verdicts(observations: Observations): Record<SpaceRow, string> {
  const graded = gradeSpaces(observations)
  return Object.fromEntries(SPACE_ROWS.map((row) => [row, graded.get(row)?.verdict ?? "missing"])) as Record<
    SpaceRow,
    string
  >
}

const OFF_SPACE_ROWS: readonly SpaceRow[] = [
  "copy-spaces",
  "display-spaces",
  "hwcapture-off-space",
  "sck-off-space",
  "ax-windows-off-space",
  "ax-press-off-space",
  "space-visit-activate",
]

describe("second Space precondition", () => {
  test("a measured second Space with every leg working confirms every row", () => {
    expect(Object.values(verdicts(measured()))).toEqual(SPACE_ROWS.map(() => "CONFIRMS"))
  })

  test("without a second Space every off-Space row is UNMEASURED{no_second_space}, never a verdict", () => {
    const base = measured()
    const graded = gradeSpaces({ ...base, person: { started: true, enteredFullScreen: false, note: "timeout" } })
    expect(graded.get("second-space-fullscreen")?.verdict).toBe("CONTRADICTS")
    for (const row of OFF_SPACE_ROWS) {
      expect(graded.get(row)?.verdict).toBe("UNMEASURED")
      expect(graded.get(row)?.evidence).toStartWith("no_second_space")
    }
    expect(graded.get("hwcapture")?.verdict).toBe("CONFIRMS")
  })

  test("a full-screen window that leaves the target on screen is not a second Space", () => {
    const base = measured()
    const graded = gradeSpaces({ ...base, after: { ...base.after, targetOnScreen: true } })
    expect(graded.get("second-space-fullscreen")?.verdict).toBe("CONTRADICTS")
    expect(graded.get("sck-off-space")?.evidence).toStartWith("no_second_space")
  })

  test("a leg whose target was on the current Space while it ran never confirms", () => {
    const base = measured()
    const onSpace = { targetOnScreen: true, active: DESKTOP, target: [DESKTOP] }
    const graded = gradeSpaces({
      ...base,
      after: { ...base.after, hw: { result: goodFrame, around: { before: offSpace, after: onSpace } } },
    })
    expect(graded.get("hwcapture-off-space")?.verdict).toBe("UNMEASURED")
    expect(graded.get("hwcapture-off-space")?.evidence).toStartWith("target_on_current_space")
  })

  test("visibility alone cannot confirm placement or any dependent result", () => {
    // given the same off-screen target as the hosted reports, with uncertain Space reads
    const base = measured()
    for (const patch of [
      { target: [] },
      { target: null },
      { target: [42] },
      { target: [DESKTOP, PERSON_SPACE] },
      { target: [DESKTOP, 0] },
      { person: null },
      { person: [] },
      { person: [DESKTOP] },
      { displayCurrent: [] },
      { displayCurrent: null },
      { active: null },
      { active: 0, person: [0], displayCurrent: [0] },
      { active: 1.5, person: [1.5], displayCurrent: [1.5] },
    ]) {
      // when the other synthetic observations all succeed
      const after = { ...base.after, spaces: { ...base.after.spaces, ...patch } }
      const graded = gradeSpaces({ ...base, after })
      // then only the independent on-Space control confirms
      for (const row of ["second-space-fullscreen", ...OFF_SPACE_ROWS] as const)
        expect(graded.get(row)?.verdict).toBe("UNMEASURED")
      expect(graded.get("hwcapture")?.verdict).toBe("CONFIRMS")
    }
  })

  test("an absent initial membership cannot establish the original desktop", () => {
    const base = measured()
    const before = { ...base.before, spaces: { ...base.before.spaces, target: [] } }
    expect(gradeSpaces({ ...base, before }).get("second-space-fullscreen")?.verdict).toBe("UNMEASURED")
  })

  test("stale Space IDs cannot contradict a transition the fixture never completed", () => {
    // given a missing fixture or an unknown full-screen outcome
    const base = measured()
    const spaces = { ...base.after.spaces, target: [PERSON_SPACE], displayCurrent: [DESKTOP] }
    for (const person of [
      { ...base.person, started: false },
      { ...base.person, enteredFullScreen: null },
    ]) {
      // when both membership and display reads look like counterexamples
      const graded = gradeSpaces({ ...base, person, after: { ...base.after, spaces } })
      // then neither read establishes a negative
      expect(graded.get("copy-spaces")?.verdict).toBe("UNMEASURED")
      expect(graded.get("display-spaces")?.verdict).toBe("UNMEASURED")
    }
  })

  test("a lost membership or active Space change on either side invalidates only that leg", () => {
    const base = measured()
    for (const change of [{ target: [] }, { target: null }, { target: [42] }, { active: 42 }, { active: null }]) {
      const uncertain = { ...offSpace, ...change }
      for (const around of [
        { before: uncertain, after: offSpace },
        { before: offSpace, after: uncertain },
      ]) {
        const after = { ...base.after, sck: { ...base.after.sck, around } }
        const graded = gradeSpaces({ ...base, after })
        expect(graded.get("sck-off-space")?.verdict).toBe("UNMEASURED")
        expect(graded.get("hwcapture-off-space")?.verdict).toBe("CONFIRMS")
      }
    }
  })
})

describe("off-Space legs", () => {
  test("returning to the desktop invalidates AX reads and activation even after a valid transition", () => {
    // given
    const base = measured()
    const current = { ...offSpace, active: DESKTOP, targetOnScreen: true }
    // when
    const after = {
      ...base.after,
      axWindows: { ...base.after.axWindows, around: { before: offSpace, after: current } },
      visit: { ...base.after.visit, before: current },
    }
    const graded = gradeSpaces({ ...base, after })
    // then
    expect(graded.get("ax-windows-off-space")?.verdict).toBe("UNMEASURED")
    expect(graded.get("space-visit-activate")?.verdict).toBe("UNMEASURED")
  })

  test("an off-Space frame cannot confirm without the matching on-Space control", () => {
    // given
    const base = measured()
    const before = { ...base.before, hw: { kind: "error", note: "timeout" } as const }
    // when
    const graded = gradeSpaces({ ...base, before })
    // then
    expect(graded.get("hwcapture-off-space")?.verdict).toBe("UNMEASURED")
  })

  test("SCK that cannot list the off-Space window contradicts only when SCK worked on the current Space", () => {
    const base = measured()
    const notListed = { kind: "not-listed", note: "absent" } as const
    const after = { ...base.after, sck: { ...base.after.sck, result: notListed } }
    expect(gradeSpaces({ ...base, after }).get("sck-off-space")?.verdict).toBe("CONTRADICTS")
    const brokenControl = { ...base.before, sck: { kind: "error", note: "timed out" } as const }
    expect(gradeSpaces({ ...base, before: brokenControl, after }).get("sck-off-space")?.verdict).toBe("UNMEASURED")
  })

  test("a blank SkyLight frame of the off-Space window contradicts", () => {
    const base = measured()
    const blank = { kind: "frame", fixtureColorFraction: 0.02, note: "transparent" } as const
    const after = { ...base.after, hw: { ...base.after.hw, result: blank } }
    expect(gradeSpaces({ ...base, after }).get("hwcapture-off-space")?.verdict).toBe("CONTRADICTS")
  })

  test("AXWindows dropping the off-Space window contradicts against the on-Space control", () => {
    const base = measured()
    const after = {
      ...base.after,
      axWindows: {
        ...base.after.axWindows,
        result: { kind: "read", contains: false, count: 0, note: "gone" } as const,
      },
    }
    expect(gradeSpaces({ ...base, after }).get("ax-windows-off-space")?.verdict).toBe("CONTRADICTS")
  })

  test("an AX press confirms only on exactly one toggle", () => {
    const base = measured()
    const press = (toggles: number) => ({
      ...base.after,
      axPress: { ...base.after.axPress, result: { kind: "pressed", lookup: "token", toggles, note: "" } as const },
    })
    expect(gradeSpaces({ ...base, after: press(0) }).get("ax-press-off-space")?.verdict).toBe("CONTRADICTS")
    expect(gradeSpaces({ ...base, after: press(2) }).get("ax-press-off-space")?.verdict).toBe("CONTRADICTS")
    expect(gradeSpaces({ ...base, after: press(1) }).get("ax-press-off-space")?.evidence).toContain("token")
  })

  test("Space ids that place the off-screen target on the active Space contradict copy-spaces", () => {
    const base = measured()
    const spaces = { ...base.after.spaces, target: [PERSON_SPACE] }
    expect(gradeSpaces({ ...base, after: { ...base.after, spaces } }).get("copy-spaces")?.verdict).toBe("CONTRADICTS")
  })

  test("a per-display current Space that ignores the switch contradicts display-spaces", () => {
    const base = measured()
    const spaces = { ...base.after.spaces, displayCurrent: [DESKTOP] }
    expect(gradeSpaces({ ...base, after: { ...base.after, spaces } }).get("display-spaces")?.verdict).toBe(
      "CONTRADICTS",
    )
  })

  for (const [switched, returned, expected] of [
    [false, true, "CONTRADICTS"],
    [false, false, "CONTRADICTS"],
    [true, false, "CONTRADICTS"],
    [true, true, "CONFIRMS"],
  ] as const) {
    test(`space-visit-activate switched=${switched} returned=${returned}: ${expected}`, () => {
      // given
      const base = measured()
      const visit = { kind: "tried", before: offSpace, method: "both", switched, returned, note: "" } as const
      // when
      const graded = gradeSpaces({ ...base, after: { ...base.after, visit } })
      // then
      expect(graded.get("space-visit-activate")?.verdict).toBe(expected)
    })
  }
})

describe("committed ledger compare", () => {
  const row = (question: SpaceRow, image: string, verdict: "CONFIRMS" | "CONTRADICTS" | "UNMEASURED") =>
    formatRow({ question, image, verdict, evidence: "e", rerun: "r" })
  const ledger = (...rows: string[]) => `${[LEDGER_HEADER, ...rows].join("\n")}\n`

  test("a duplicate row cannot overwrite an unmeasured verdict", () => {
    const first = row("copy-spaces", "macos-15", "UNMEASURED")
    const last = row("copy-spaces", "macos-15", "CONFIRMS")
    expect(() => compareLedgers(ledger(last), ledger(first, last))).toThrow("duplicate ledger row")
  })

  test("a verdict that differs from the committed one, or a row missing on either side, is a mismatch", () => {
    const committed = ledger(row("hwcapture", "macos-15", "CONFIRMS"), row("copy-spaces", "macos-15", "CONFIRMS"))
    const fresh = ledger(row("hwcapture", "macos-15", "CONTRADICTS"), row("sck-off-space", "macos-15", "UNMEASURED"))
    expect(compareLedgers(committed, fresh)).toEqual([
      "hwcapture@macos-15: committed CONFIRMS, measured CONTRADICTS",
      "copy-spaces@macos-15: committed CONFIRMS, measured nothing",
      "sck-off-space@macos-15: committed nothing, measured UNMEASURED",
    ])
    expect(compareLedgers(committed, committed)).toEqual([])
  })
})
