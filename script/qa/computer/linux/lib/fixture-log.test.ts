import { describe, expect, test } from "bun:test"
import { parseEvents } from "./fixture-log.ts"

describe("a fixture's log", () => {
  test("#given a line still being written #when it is read #then only the complete lines count", () => {
    expect(parseEvents('{"kind":"down","x":3}\n{"kind":"u')).toEqual([{ kind: "down", x: 3 }])
    expect(parseEvents("")).toEqual([])
  })
})
