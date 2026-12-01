import { describe, expect, test } from "bun:test"
import type { ThreadToolResult } from "../contracts/results"
import { newest } from "./reads"

// readThread windows thread_read to `limit` itself (or to its ceiling, reporting `reduced`, #16086); the SDK's own
// newest-items cut runs after it and must leave that window as it is.
const page = (count: number, extra: Record<string, unknown> = {}) =>
  ({
    kind: "ok",
    items: Array.from({ length: count }, (_, index) => ({ id: String(index) })),
    ...extra,
  }) as unknown as ThreadToolResult

describe("the SDK read's newest-items cut over readThread's window", () => {
  test("#given a page readThread already cut to the limit #then the cut keeps every item", () => {
    const windowed = page(5)
    expect(newest(windowed, 5)).toEqual(windowed)
  })

  test("#given a limit over the ceiling that readThread reduced #then the cut keeps the reduced page and its report", () => {
    const reduced = page(200, { reduced: { limit: { requested: 500, used: 200 } } })
    expect(newest(reduced, 500)).toEqual(reduced)
  })

  test("#given no limit #then the page passes through", () => {
    const whole = page(3)
    expect(newest(whole, undefined)).toEqual(whole)
  })
})
