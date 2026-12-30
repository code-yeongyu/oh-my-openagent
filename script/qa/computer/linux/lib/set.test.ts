// The `--all` set contract (R55/R55a): one `SET linux/<session> pass=<n> fail=<n> blocked=<n>`
// line, a failing scenario counts fail and makes the exit non-zero, and a scenario the host
// cannot admit counts blocked with its reason, never pass.
import { expect, test } from "bun:test"

import { verdict, type Scenario } from "./scenario.ts"
import { admission, BLOCKED_EXIT, type Outcome, owes, setExitCode, setLine } from "./set.ts"

function scenario(name: string, sessions: Scenario["sessions"], requires: readonly string[] = []): Scenario {
  return {
    name,
    admit: "os",
    sessions,
    requires,
    run: () => Promise.resolve({ checks: {}, facts: {}, observer: { before: {}, after: {} } }),
  }
}

function ran(name: string, ok: boolean): Outcome {
  return {
    kind: "ran",
    result: verdict(name, "xvfb", { checks: { holds: ok }, facts: {}, observer: { before: {}, after: {} } }),
  }
}

test("a failing scenario counts fail=1 and makes the set exit non-zero", () => {
  const outcomes = [ran("a", true), ran("b", false)]
  expect(setLine("xvfb", outcomes)).toBe("SET linux/xvfb pass=1 fail=1 blocked=0")
  expect(setExitCode(outcomes)).not.toBe(0)
})

test("a scenario the session cannot admit counts blocked with its reason, never pass", () => {
  const reason = admission(scenario("no-display", ["none"]), "xvfb", undefined)
  expect(reason).toBeDefined()
  const outcomes: Outcome[] = [
    ran("a", true),
    { kind: "blocked", scenario: "no-display", reason: reason ?? "", owed: false },
  ]
  expect(setLine("xvfb", outcomes)).toBe("SET linux/xvfb pass=1 fail=0 blocked=1")
  expect(setExitCode(outcomes)).toBe(0)
})

test("a session that did not start blocks every scenario under it", () => {
  const reason = admission(scenario("xft-dpi-scale", ["xorg"]), "xorg", "runs directly on the host")
  expect(reason).toContain("runs directly on the host")
  expect(admission(scenario("xft-dpi-scale", ["xvfb"]), "xvfb", undefined)).toBeUndefined()
})

test("a scenario whose host tool is missing counts blocked naming the tool, never fail", () => {
  const needs = scenario("occluder-oracle", ["xvfb"], ["xdotool", "xwd"])
  const reason = admission(needs, "xvfb", undefined, (tool) => tool === "xwd")
  expect(reason).toContain("xdotool")
  expect(reason).not.toContain("xwd")
  expect(admission(needs, "xvfb", undefined, () => true)).toBeUndefined()
})

test("a blocked scenario of the session itself fails the set, and one of another session does not", () => {
  const blocked = (sessions: Scenario["sessions"]): Outcome => {
    const needs = scenario("athena", sessions, ["xmessage"])
    const reason = admission(needs, "xvnc", undefined, () => false) ?? ""
    return { kind: "blocked", scenario: needs.name, reason, owed: owes(needs, "xvnc") }
  }
  expect(setExitCode([ran("a", true), blocked(["xvfb"])])).toBe(0)
  expect(setExitCode([ran("a", true), blocked(["xvfb", "xvnc"])])).toBe(BLOCKED_EXIT)
})

test("a set in which nothing passed and nothing failed exits non-zero with its own code, so it never reads as green", () => {
  const blocked: Outcome[] = [
    { kind: "blocked", scenario: "a", reason: "this host lacks xfwm4", owed: true },
    { kind: "blocked", scenario: "b", reason: "this host lacks xfwm4", owed: true },
  ]
  expect(setLine("xvfb", blocked)).toBe("SET linux/xvfb pass=0 fail=0 blocked=2")
  expect(setExitCode(blocked)).toBe(BLOCKED_EXIT)
  expect(setExitCode([ran("a", false), ...blocked])).toBe(1)
  expect(setExitCode([])).toBe(BLOCKED_EXIT)
})
