import { describe, expect, test } from "bun:test"

import { type ConsoleFacts, ConsoleLostError, consoleLossIn, offConsoleCause } from "./console.ts"
import { parseEvents } from "./events.ts"
import { summarize, verdict } from "./summary.ts"
import { cleanRun } from "./summary-fixture.ts"

const held: ConsoleFacts = { readable: true, onConsole: true, loginDone: true, screenLocked: false }
const lost = { kind: "console_lost", input: "key", console: { ...held, onConsole: false }, mayBeDown: [] } as const

describe("whether a login session may post input", () => {
  test("a session that is on the console, logged in and unlocked may", () => {
    expect(offConsoleCause(held)).toBeUndefined()
  })

  const refused: readonly (readonly [string, ConsoleFacts, string])[] = [
    ["an unreadable session", { ...held, readable: false }, "its login session's state is unreadable"],
    ["a session off the console", { ...held, onConsole: false }, "its login session does not hold the console"],
    ["a session still logging in", { ...held, loginDone: false }, "its login session has not finished logging in"],
    ["a locked session", { ...held, screenLocked: true }, "its login session's screen is locked"],
  ]
  for (const [what, facts, cause] of refused)
    test(`${what} may not, and the cause is named`, () => {
      expect(offConsoleCause(facts)).toBe(cause)
    })
})

describe("a helper's report that it refused to post", () => {
  test("carries the input it refused and the cause", () => {
    const loss = consoleLossIn(lost)
    expect(loss).toEqual({ input: "key", console: lost.console, mayBeDown: [] })
    if (loss === undefined) throw new Error("the loss was not recognised")
    expect(new ConsoleLostError(loss).message).toBe(
      "console lost before a key post: its login session does not hold the console; no further input is posted",
    )
  })

  test("names each key and button whose release it refused, in the event and in every line about the loss", () => {
    const pressed = { ...lost, mayBeDown: ["key 59", "left mouse button"] }
    const [event] = parseEvents(JSON.stringify({ t: 2_000, ...pressed })).events
    if (event?.kind !== "console_lost") throw new Error("the loss is no sentinel event")
    expect(event.mayBeDown).toEqual(pressed.mayBeDown)
    const named = "its login session does not hold the console; may still be down: key 59, left mouse button"
    expect(new ConsoleLostError(event).message).toContain(named)
    expect(summarize(cleanRun([event])).faults).toEqual([`console: lost before a key post: ${named}`])
  })

  test("is not read out of any other report", () => {
    expect(consoleLossIn({ posted: true })).toBeUndefined()
    expect(consoleLossIn({ ...lost, console: { onConsole: false } })).toBeUndefined()
    expect(consoleLossIn({ ...lost, mayBeDown: undefined })).toBeUndefined()
    expect(consoleLossIn(null)).toBeUndefined()
  })

  test("makes the recording invalid at any moment of it and names the cause", () => {
    for (const t of [500, 2_000]) {
      const summary = summarize(cleanRun([{ t, ...lost }]))
      expect(verdict(summary)).toBe("invalid")
      expect(summary.faults).toEqual(["console: lost before a key post: its login session does not hold the console"])
    }
  })

  test("is a sentinel event only with every session fact present", () => {
    expect(parseEvents(JSON.stringify({ t: 1, ...lost })).events).toEqual([{ t: 1, ...lost }])
    const partial = parseEvents(JSON.stringify({ t: 1, ...lost, console: { readable: true } }))
    expect(partial.events).toEqual([])
    expect(partial.faults).toHaveLength(1)
  })
})
