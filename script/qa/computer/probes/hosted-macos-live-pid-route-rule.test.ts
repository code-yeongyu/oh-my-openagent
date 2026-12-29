import { describe, expect, test } from "bun:test"
import { offSpaceProof } from "./hosted-macos-live-pid-route.ts"
import { type Cell, decidePidRow, echoed } from "./hosted-macos-live-pid-route-rule.ts"

// The P2 decision rule as behaviour: a row CONFIRMS only when the fixture window's own event log shows the cell's
// tagged press and release, either verdict needs a global click that reached the same fixture in the same run, and the
// off-Space row also needs proof that the window really sat on another Space.

const pair = (tag: number) => [
  `1 400 300 active=false key=false tag=${tag}`,
  `2 400 300 active=false key=false tag=${tag}`,
]
const cell = (recipe: string, focus: string, tag: number, lines: readonly string[]): Cell => ({
  recipe,
  focus,
  tag,
  lines,
  measured: true,
  note: "",
})

describe("pid-route echo detection", () => {
  test("a press and a release with the cell tag is an echo", () => {
    expect(echoed(pair(11), 11)).toBe(true)
  })

  test("a press alone, another tag, or a move is not an echo", () => {
    expect(echoed(["1 400 300 active=true key=true tag=11"], 11)).toBe(false)
    expect(echoed(pair(12), 11)).toBe(false)
    expect(echoed(["5 400 300 active=true key=true tag=11", "5 400 300 active=true key=true tag=11"], 11)).toBe(false)
  })

  test.each([
    { lines: pair(11).reverse(), tag: 11 },
    { lines: pair(0), tag: 0 },
    { lines: ["app1 wn=42 tag=11", "app2 wn=42 tag=11"], tag: 11 },
  ])("rejects non-window, untagged or out-of-order receipts %j", ({ lines, tag }) => {
    expect(echoed(lines, tag)).toBe(false)
  })

  test("the prologue tag (tag + 1) never counts for the cell", () => {
    expect(echoed(pair(12), 11)).toBe(false)
  })
})

describe("pid-route row verdict", () => {
  const control = { reached: true, note: "global click reached" }

  test("one echoing cell confirms and names its recipe and focus condition", () => {
    const answer = decidePidRow(
      [cell("legacy-cg", "front", 10, []), cell("stamped", "back-primed", 20, pair(20))],
      control,
      { offSpace: null },
    )
    expect(answer.verdict).toBe("CONFIRMS")
    expect(answer.evidence).toContain("stamped/back-primed")
  })

  test("no echo with a reaching control contradicts", () => {
    const answer = decidePidRow([cell("legacy-cg", "front", 10, [])], control, { offSpace: null })
    expect(answer.verdict).toBe("CONTRADICTS")
  })

  test("no echo without a reaching control is unmeasured, never a no", () => {
    const answer = decidePidRow(
      [cell("legacy-cg", "front", 10, [])],
      { reached: false, note: "nothing" },
      {
        offSpace: null,
      },
    )
    expect(answer.verdict).toBe("UNMEASURED")
  })

  test.each([null, { proven: true, note: "window space 9 active 1" }])(
    "a tagged echo without a working global control stays unmeasured (placement %j)",
    (offSpace) => {
      const answer = decidePidRow(
        [cell("stamped-auth", "back-primed", 10, pair(10))],
        { reached: false, note: "miss" },
        { offSpace },
      )
      expect(answer.verdict).toBe("UNMEASURED")
    },
  )

  test("an empty matrix cannot contradict delivery", () => {
    expect(decidePidRow([], control, { offSpace: null }).verdict).toBe("UNMEASURED")
  })

  test("an unmeasured attempt cannot confirm from a matching pair", () => {
    const failed = { ...cell("stamped-auth", "back-primed", 20, pair(20)), measured: false }
    expect(decidePidRow([failed], control, { offSpace: null }).verdict).toBe("UNMEASURED")
  })

  test("a failed post cannot turn a partial matrix into a negative", () => {
    const failed = { ...cell("stamped-auth", "back-primed", 20, []), measured: false }
    expect(decidePidRow([cell("legacy-sl", "back", 10, []), failed], control, { offSpace: null }).verdict).toBe(
      "UNMEASURED",
    )
  })

  test("an incomplete matrix never confirms even when another cell echoes", () => {
    const dead = { ...cell("stamped-auth", "back-primed", 30, pair(30)), measured: false }
    const answer = decidePidRow([cell("stamped", "front", 10, pair(10)), dead], control, { offSpace: null })
    expect(answer.verdict).toBe("UNMEASURED")
    expect(answer.evidence).toContain("incomplete pid-route matrix")
  })

  test("the off-Space row without proof of another Space is unmeasured even with an echo", () => {
    const answer = decidePidRow([cell("stamped", "back", 10, pair(10))], control, {
      offSpace: { proven: false, note: "window space 1 equals active 1" },
    })
    expect(answer.verdict).toBe("UNMEASURED")
    expect(answer.evidence).toContain("window space 1 equals active 1")
  })

  test("the off-Space row with proof follows the echo rule", () => {
    const proof = { proven: true, note: "window space 9 active 1" }
    expect(decidePidRow([cell("stamped", "back", 10, pair(10))], control, { offSpace: proof }).verdict).toBe("CONFIRMS")
    expect(decidePidRow([cell("stamped", "back", 10, [])], control, { offSpace: proof }).verdict).toBe("CONTRADICTS")
  })
})

describe("pid-route off-Space placement", () => {
  const placed = { activeSpace: 1, createdSpace: 8, moved: true, onScreen: false, windowSpaces: [8] }
  const control = { reached: true, note: "global click reached" }

  test.each([
    { activeSpace: 1, createdSpace: 8, moved: true, onScreen: false, windowSpaces: [] },
    { activeSpace: 1, createdSpace: 11, moved: true, onScreen: false, windowSpaces: [] },
  ])("hosted report %j cannot confirm even with a tagged pair", (report) => {
    const answer = decidePidRow([cell("stamped", "back", 10, pair(10))], control, {
      offSpace: offSpaceProof(report),
    })
    expect(answer.verdict).toBe("UNMEASURED")
  })

  test("a failed membership read stays distinct from an empty result", () => {
    const failed = offSpaceProof({ ...placed, windowSpaces: null })
    expect(failed.note).toContain("query failed")
    expect(decidePidRow([], control, { offSpace: failed }).verdict).toBe("UNMEASURED")
    expect(offSpaceProof({ ...placed, windowSpaces: [] }).note).not.toContain("query failed")
  })

  test.each([
    { windowSpaces: [9] },
    { windowSpaces: [1, 8] },
    { windowSpaces: [8, "1"] },
    { activeSpace: 0 },
    { activeSpace: undefined },
    { createdSpace: 0, windowSpaces: [0] },
    { createdSpace: 1, windowSpaces: [1] },
    { moved: false },
    { onScreen: true },
  ])("rejects ambiguous or inconsistent placement %j", (change) => {
    expect(offSpaceProof({ ...placed, ...change }).proven).toBe(false)
  })

  test("membership in the created Space with the active Space excluded proves placement", () => {
    expect(offSpaceProof(placed).proven).toBe(true)
  })
})
