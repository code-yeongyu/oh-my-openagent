import { describe, expect, test } from "bun:test"

import { computerRules, type PermissionSource } from "./permission-rules"

const source = (permission: unknown, preset: string | undefined = "full-access", flag?: string): PermissionSource => ({
  getSettings: () => ({ permission }),
  getPermissionPreset: () => preset,
  getFlag: (name) => (name === "permission" ? flag : undefined),
})

describe("the rules for computer use", () => {
  test.each([
    ["nothing said, in full access", source(undefined), "allow", "ask"],
    ["nothing said, in a preset that asks", source(undefined, "ask"), "ask", "ask"],
    ["a host that says nothing", { getFlag: () => undefined }, "ask", "ask"],
    ["one rule for both", source({ computer: "allow" }), "allow", "allow"],
    ["one rule for each", source({ computer: { read: "deny", exec: "allow" } }), "deny", "allow"],
    ["the last rule counts", source({ computer: { exec: "deny", "*": "allow" } }), "allow", "allow"],
    ["a rule for every tool", source({ "*": "deny" }), "deny", "deny"],
    ["a rule for other tools", source({ computers: "deny", bash: "allow" }), "allow", "ask"],
    ["an action nobody knows", source({ computer: { exec: "Allow", read: true } }), "ask", "ask"],
    ["a pattern is no expression", source({ "c.mputer": "deny" }), "allow", "ask"],
    ["rules that are no map", source("allow"), "allow", "ask"],
    ["a rule that is no action", source({ computer: null }), "ask", "ask"],
  ] as const)("%s", (_name, host, read, exec) => {
    expect(computerRules(host)).toEqual({ read, exec })
  })

  test("the command line decides last", () => {
    const settings = { computer: { read: "deny", exec: "allow" } }
    expect(computerRules(source(settings, "full-access", "computer:exec=deny, computer:read=allow"))).toEqual({
      read: "allow",
      exec: "deny",
    })
    expect(computerRules(source(settings, "ask", "computer=allow"))).toEqual({ read: "allow", exec: "allow" })
  })

  // Which layer a rule came from is not told, and a project's stricter preset overrides the user's own allow.
  test("an allow in the settings does not widen a stricter preset, and a deny always holds", () => {
    expect(computerRules(source({ computer: "allow" }, "ask"))).toEqual({ read: "ask", exec: "ask" })
    expect(computerRules(source({ computer: "deny" }, "ask"))).toEqual({ read: "deny", exec: "deny" })
  })
})
