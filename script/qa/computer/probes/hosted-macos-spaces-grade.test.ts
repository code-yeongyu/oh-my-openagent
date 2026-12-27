import { describe, expect, test } from "bun:test"
import {
  fullScreenOutcome,
  gradeSpaces,
  type Observations,
  SPACE_ROWS,
  type SpaceRow,
} from "./hosted-macos-spaces-grade.ts"

const DESKTOP = 1
const PERSON_SPACE = 9
const goodFrame = { kind: "frame", fixtureColorFraction: 0.88, note: "frame" } as const
const offSpace = { targetOnScreen: false, active: PERSON_SPACE, target: [DESKTOP] }
const onDesktop = { targetOnScreen: true, active: DESKTOP, target: [DESKTOP] }
const moved = { kind: "tried", method: "activate", arrived: true, note: "" } as const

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
    person: { started: true, fullScreenOutcome: "entered", note: "entered" },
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
      visit: { ...moved, before: offSpace },
      comeback: { ...moved, before: onDesktop },
    },
  }
}

function verdicts(observations: Observations): string[] {
  const graded = gradeSpaces(observations)
  return SPACE_ROWS.map((row) => graded.get(row)?.verdict ?? "missing")
}

const ON_SPACE_ROWS: readonly SpaceRow[] = ["second-space-fullscreen", "hwcapture"]
const OFF_SPACE_ROWS = SPACE_ROWS.filter((row) => !ON_SPACE_ROWS.includes(row))

describe("second Space precondition", () => {
  test("a measured second Space with every leg working confirms every row", () => {
    expect(verdicts(measured())).toEqual(SPACE_ROWS.map(() => "CONFIRMS"))
  })

  test("a verified full-screen refusal leaves every off-Space row UNMEASURED{no_second_space}", () => {
    const base = measured()
    const refused = fullScreenOutcome({ window: 7, outcome: "failed", fullScreen: false })
    const graded = gradeSpaces({ ...base, person: { started: true, fullScreenOutcome: refused, note: "failed" } })
    expect(graded.get("second-space-fullscreen")?.verdict).toBe("CONTRADICTS")
    for (const row of OFF_SPACE_ROWS) {
      expect(graded.get(row)?.verdict).toBe("UNMEASURED")
      expect(graded.get(row)?.evidence).toStartWith("no_second_space")
    }
    expect(graded.get("hwcapture")?.verdict).toBe("CONFIRMS")
  })

  test("a 15 s full-screen timeout stays distinct from a refusal and grades UNMEASURED", () => {
    const base = measured()
    const timedOut = fullScreenOutcome({ window: 7, outcome: "timeout", fullScreen: false })
    expect(timedOut).toBe("timeout")
    const graded = gradeSpaces({ ...base, person: { started: true, fullScreenOutcome: timedOut, note: "timeout" } })
    expect(graded.get("second-space-fullscreen")?.verdict).toBe("UNMEASURED")
    expect(graded.get("second-space-fullscreen")?.evidence).toStartWith("full-screen timeout")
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
      { ...base.person, fullScreenOutcome: null },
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

  test("the visit and the return are graded apart", () => {
    const base = measured()
    const verdict = (arrived: boolean) => (arrived ? "CONFIRMS" : "CONTRADICTS")
    for (const [there, back] of [
      [false, true],
      [true, false],
      [false, false],
    ] as const) {
      const visit = { ...moved, before: offSpace, arrived: there }
      const comeback = { ...moved, before: onDesktop, arrived: back }
      const graded = gradeSpaces({ ...base, after: { ...base.after, visit, comeback } })
      expect(graded.get("space-visit-activate")?.verdict).toBe(verdict(there))
      expect(graded.get("space-return-activate")?.verdict).toBe(verdict(back))
    }
  })

  test("a return that did not start on the target's desktop is no measurement", () => {
    const base = measured()
    const starts = [offSpace, { ...onDesktop, target: null }, { ...onDesktop, targetOnScreen: false }]
    const unstarted = { kind: "error", note: "no way to the desktop" } as const
    for (const comeback of [unstarted, ...starts.map((before) => ({ ...moved, before }))]) {
      const graded = gradeSpaces({ ...base, after: { ...base.after, comeback } })
      expect(graded.get("space-return-activate")?.verdict).toBe("UNMEASURED")
      expect(graded.get("space-visit-activate")?.verdict).toBe("CONFIRMS")
    }
  })
})
