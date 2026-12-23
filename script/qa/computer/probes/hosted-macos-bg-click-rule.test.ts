import { describe, expect, test } from "bun:test"
import {
  type ClickRead,
  gradeClick,
  gradeDualControl,
  gradeTitleBar,
  gradeToggle,
  offSpaceGate,
  summary,
} from "./hosted-macos-bg-click-rule.ts"

const down = "1 380 408 active=false key=false wn=42 tag=9"
const up = "2 380 408 active=false key=false wn=42 tag=9"
const primer = ["1 239 199 active=false key=false wn=42 tag=9", "2 239 199 active=false key=false wn=42 tag=9"]

const read = (over: Partial<ClickRead> = {}): ClickRead => ({
  aim: { x: 380.5, y: 408 },
  tag: 9,
  window: 42,
  lines: [...primer, down, up],
  answer: { accepted: 3 },
  otherFrontBefore: true,
  otherFrontAfter: true,
  ...over,
})

describe("gradeClick", () => {
  test("#given one press and one release at the aim #then it passes and ignores the primer taps", () => {
    expect(gradeClick("x", read()).verdict).toBe("PASS")
  })

  test.each([
    ["delivered twice", { lines: [down, down, up, up] }],
    ["never delivered", { lines: primer }],
    ["another window", { lines: [down, up].map((line) => line.replace("wn=42", "wn=43")) }],
    ["untagged", { lines: [down, up].map((line) => line.replace("tag=9", "tag=0")) }],
    ["the target came to the front", { otherFrontAfter: false }],
    ["refused part way", { answer: { accepted: 1 } }],
  ] satisfies [string, Partial<ClickRead>][])("#given %s #then it fails", (_name, over) => {
    expect(gradeClick("x", read(over)).verdict).toBe("FAIL")
  })

  test("#given no other app in front #then nothing about the background was measured", () => {
    expect(gradeClick("x", read({ otherFrontBefore: false })).verdict).toBe("UNMEASURED")
  })
})

test("a control must act exactly once, whatever the window logged", () => {
  const swallowed = read({ lines: [down] })
  expect([0, 1, 2].map((toggles) => gradeToggle(swallowed, toggles).verdict)).toEqual(["FAIL", "PASS", "FAIL"])
  expect(gradeToggle(read({ otherFrontAfter: false }), 1).verdict).toBe("FAIL")
  expect(gradeToggle(read({ otherFrontBefore: false }), 1).verdict).toBe("UNMEASURED")
})

test("a title bar click passes only as a typed refusal with an empty window log", () => {
  const answer = { accepted: 0, refused: { code: "BackgroundUnavailable", reason: "provider_self_activates" } }
  expect(gradeTitleBar(read({ answer, lines: [] })).verdict).toBe("PASS")
  expect(gradeTitleBar(read({ answer })).verdict).toBe("FAIL")
  expect(gradeTitleBar(read({ lines: [] })).verdict).toBe("FAIL")
})

test("the dual post control needs both deliveries", () => {
  expect(gradeDualControl(read({ lines: [down, down, up, up] })).verdict).toBe("PASS")
  expect(gradeDualControl(read()).verdict).toBe("UNMEASURED")
})

test("the off-Space leg opens only on this image's CONFIRMS", () => {
  const ledger = (verdict: string) =>
    `row\timage\tverdict\tevidence\npost-to-pid-echo\tmacos-15\tCONFIRMS\te\npost-to-pid-off-space\tmacos-15\t${verdict}\te\n`
  expect(offSpaceGate(ledger("CONFIRMS"), "macos-15").open).toBe(true)
  for (const verdict of ["UNMEASURED", "CONTRADICTS"])
    expect(offSpaceGate(ledger(verdict), "macos-15").open).toBe(false)
  expect(offSpaceGate(ledger("CONFIRMS"), "macos-26").open).toBe(false)
  expect(offSpaceGate("", "macos-15").open).toBe(false)
})

test("an owed leg is not a pass and only a failure is red", () => {
  const owed = { id: "bg-click-off-space", verdict: "OWED", evidence: "why" } as const
  expect(summary([owed])).toEqual({
    text: "bg-click-off-space\tOWED\twhy\nBG_CLICK pass=0 fail=0 unmeasured=0 owed=1",
    exitCode: 0,
  })
  expect(summary([owed, { ...owed, verdict: "FAIL" }]).exitCode).toBe(1)
})
