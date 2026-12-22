import { describe, expect, test } from "bun:test"

import { frontsOf, leaseEvidence } from "./lease-evidence.ts"
import { cleanRun, TARGET_PID, USER_PID } from "./summary-fixture.ts"
import type { SentinelEvent } from "./summary.ts"

const front = (t: number, pid: number): SentinelEvent => ({ t, kind: "activation", via: "notification", pid })
const fronts = (...events: SentinelEvent[]) => frontsOf(cleanRun(events), USER_PID, TARGET_PID)

describe("who had the front during a lease", () => {
  test("a visit that returns once names each front once, however often it was read", () => {
    expect(fronts()).toEqual(["user"])
    expect(fronts(front(1_200, TARGET_PID), front(1_210, TARGET_PID), front(1_900, USER_PID))).toEqual([
      "user",
      "target",
      "user",
    ])
  })

  test("a second visit and a stranger in front both show", () => {
    expect(fronts(front(1_200, TARGET_PID), front(1_300, USER_PID), front(1_400, 999), front(1_500, USER_PID))).toEqual(
      ["user", "target", "user", "other", "user"],
    )
  })

  test("only the recording counts, and a front nobody read before it is not made up", () => {
    expect(fronts(front(900, TARGET_PID), front(950, USER_PID), front(3_500, TARGET_PID))).toEqual(["user"])
    expect(fronts(front(900, TARGET_PID), front(1_200, USER_PID))).toEqual(["target", "user"])
    const unread = cleanRun([front(1_200, TARGET_PID)]).filter(
      (event) => event.kind !== "activation" || event.t > 1_000,
    )
    expect(frontsOf(unread, USER_PID, TARGET_PID)).toEqual(["target"])
  })
})

describe("the eight signals before and after a lease", () => {
  const changes: readonly [string, SentinelEvent][] = [
    ["key_focus", { t: 2_000, kind: "focus", via: "sample", value: "target/box" }],
    ["window_raised", { t: 2_000, kind: "order", windows: ["target#2", "typist#1", "other#3"] }],
    ["pointer", { t: 2_000, kind: "pointer", via: "sample", x: 402, y: 300 }],
    ["clipboard", { t: 2_000, kind: "clipboard", changeCount: 8 }],
    ["space", { t: 2_000, kind: "space", via: "sample", value: "space-2" }],
    ["activation", front(2_000, TARGET_PID)],
    [
      "dialog",
      { t: 2_000, kind: "window_added", source: "sample", id: "x#9", ownerPid: 5, role: "", subrole: "", layer: 8 },
    ],
  ]

  test.each(changes)("a changed %s is the only difference", (signal, event) => {
    const idle = cleanRun([event]).filter(({ kind }) => kind !== "typed" && kind !== "field")
    const field: SentinelEvent = { t: 20, kind: "field", text: "", final: false }
    const { origin, afterLease } = leaseEvidence([...idle, field])
    const differing = Object.entries(origin).filter(([name, value]) => Object(afterLease)[name] !== value)
    expect(differing.map(([name]) => name)).toEqual([signal])
  })

  test("text that reached the user's field differs, and a signal nobody read stays unreadable", () => {
    expect(leaseEvidence(cleanRun()).origin.typing).toBe("text=a")
    expect(leaseEvidence(cleanRun()).afterLease.typing).toBe("text=abc")
    const blind = cleanRun().filter((event) => event.kind !== "clipboard")
    expect(leaseEvidence(blind).origin.clipboard).toBe("unreadable")
  })
})
