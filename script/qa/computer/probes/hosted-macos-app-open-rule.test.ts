import { describe, expect, test } from "bun:test"
import {
  type Gate,
  judge,
  type Leg,
  type LegName,
  pidIn,
  refusalToRun,
  type Verdict,
} from "./hosted-macos-app-open-rule.ts"

const USER = 100
const APP = 300

const quiet: Leg = {
  origin: USER,
  target: APP,
  during: [USER, USER],
  after: Array.from({ length: 12 }, () => USER),
  answer: { result: "appeared", pid: APP, window: 30 },
}
const refused = { result: "refused", code: "Internal", reason: "launch_needs_user" }
const activated = quiet.after.map((_, index) => (index < 3 ? USER : APP))

describe("a leg of the background-open check", () => {
  const cases: readonly (readonly [string, LegName, Partial<Leg>, Verdict["verdict"]])[] = [
    ["a window and an unchanged front", "reopen-background", {}, "PASS"],
    ["an activation after the call", "reopen-background", { after: activated }, "FAIL"],
    ["an activation during the call", "launch-background", { during: [USER, APP] }, "FAIL"],
    ["another application in front", "launch-background", { during: [USER, 7] }, "FAIL"],
    ["a call that failed", "reopen-background", { answer: { result: "came_forward" } }, "FAIL"],
    [
      "a window that was open already",
      "reopen-background",
      { answer: { ...quiet.answer, result: "already_open" } },
      "FAIL",
    ],
    ["another process's window", "reopen-background", { answer: { ...quiet.answer, pid: 7 } }, "FAIL"],
    ["eleven samples", "reopen-background", { after: quiet.after.slice(1) }, "UNMEASURED"],
    ["an unread sample", "reopen-background", { during: [null] }, "UNMEASURED"],
    ["the application was in front before", "reopen-background", { origin: APP }, "UNMEASURED"],
    ["the refusal", "no-menu-path", { answer: refused }, "PASS"],
    ["another refusal", "no-menu-path", { answer: { ...refused, reason: "app_unknown" } }, "FAIL"],
    ["a window instead of the refusal", "no-menu-path", {}, "FAIL"],
    ["the activating route seen", "activating-control", { after: activated }, "PASS"],
    ["the activating route not seen", "activating-control", {}, "FAIL"],
  ]
  for (const [name, leg, change, verdict] of cases) {
    test(`${leg}: ${name}`, () => {
      expect(judge(leg, { ...quiet, ...change }).verdict).toBe(verdict)
    })
  }
})

describe("where the check may run", () => {
  const hosted: Gate = {
    platform: "darwin",
    runnerEnvironment: "github-hosted",
    qaSession: undefined,
    image: "macos-15",
  }
  test("a hosted runner and a declared QA session may", () => {
    expect(refusalToRun(hosted)).toBeNull()
    expect(refusalToRun({ ...hosted, runnerEnvironment: undefined, qaSession: "1" })).toBeNull()
  })
  const refusals: readonly (readonly [string, Partial<Gate>])[] = [
    ["an undeclared Mac", { runnerEnvironment: undefined }],
    ["a self-hosted runner", { runnerEnvironment: "self-hosted" }],
    ["a QA session that is switched off", { runnerEnvironment: undefined, qaSession: "0" }],
    ["another system", { platform: "linux" }],
    ["an unnamed image", { image: undefined }],
  ]
  for (const [name, change] of refusals) {
    test(`${name} may not`, () => expect(refusalToRun({ ...hosted, ...change })).not.toBeNull())
  }
})

test("the front process is read from the tool's answer", () => {
  expect(pidIn('"pid"=4711\n')).toBe(4711)
  expect(pidIn('"pid"=[ NULL ] ')).toBeNull()
})
