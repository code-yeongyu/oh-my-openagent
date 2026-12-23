import { describe, expect, it } from "bun:test"
import { SEAM_SKIPS_STARTS_INSIDE_MATCH, SECRET_PATTERN_SOURCES } from "./redact"

describe("SEAM_SKIPS_STARTS_INSIDE_MATCH", () => {
  it("#given every scanned pattern #then each one carries an explicit seam skip decision", () => {
    // given
    const classes = SECRET_PATTERN_SOURCES.map(([patternClass]) => patternClass)

    // then
    expect(Object.keys(SEAM_SKIPS_STARTS_INSIDE_MATCH).sort()).toEqual([...classes].sort())
  })

  it("#given the skip decisions #then only the two unbounded-run token classes skip starts inside a match", () => {
    // when
    const skipping = Object.entries(SEAM_SKIPS_STARTS_INSIDE_MATCH)
      .filter(([, skips]) => skips)
      .map(([patternClass]) => patternClass)
      .sort()

    // then
    expect(skipping).toEqual(["openai_key", "vendor_token"])
  })

  it.each(SECRET_PATTERN_SOURCES.filter(([patternClass]) => SEAM_SKIPS_STARTS_INSIDE_MATCH[patternClass]))(
    "#given %s marked as skipping #then its pattern ends in one unbounded run before the trailing boundary",
    (_patternClass, source) => {
      // then
      expect(source).toMatch(/\]\+\\b$/)
      expect(source).not.toMatch(/\{\d+(?:,\d*)?\}/)
    },
  )
})
