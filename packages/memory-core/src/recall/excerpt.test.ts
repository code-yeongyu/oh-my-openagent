import { describe, expect, it } from "bun:test"
import { buildExcerpt } from "./excerpt"

describe("buildExcerpt sweep cost", () => {
  it("#given an exhausted rare term #when many common hits follow #then the sweep does not re-search the suffix for it", () => {
    // given: `rare` occurs once, more than a window before every `common`
    const commonHits = 500
    const body = `rare ${"x".repeat(260)} ${Array.from({ length: commonHits }, (_, i) => `common${i}`).join(" ")}`
    const lowered = body.toLowerCase()
    const original = String.prototype.indexOf
    let searches = 0
    String.prototype.indexOf = function (this: string, search: string, fromIndex?: number) {
      if (this === lowered) searches += 1
      return original.call(this, search, fromIndex)
    } as typeof String.prototype.indexOf
    let excerpt = ""
    try {
      excerpt = buildExcerpt(body, ["rare", "common"])
    } finally {
      String.prototype.indexOf = original
    }

    // then: the baseline wins (no window holds both terms), and no exhausted-term suffix rescan
    expect(excerpt.startsWith("rare")).toBe(true)
    expect(searches).toBeLessThanOrEqual(commonHits + 16)
  })
})
