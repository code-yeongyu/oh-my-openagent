import { describe, expect, test } from "bun:test"

import { stripAnsi } from "./strip-ansi"

describe("stripAnsi", () => {
  test("#given SGR color codes #when stripping ANSI escapes #then it returns plain text", () => {
    // given
    const text = "\x1b[31mERR\x1b[0m"

    // when
    const result = stripAnsi(text)

    // then
    expect(result).toBe("ERR")
  })

  test("#given cursor movement and an OSC title #when stripping ANSI escapes #then those sequences are removed", () => {
    // given
    const text = "\x1b[999D\x1b[J\x1b]0;npm install\x07Done"

    // when
    const result = stripAnsi(text)

    // then
    expect(result).toBe("Done")
  })

  test("#given plain text #when stripping ANSI escapes #then it is returned unchanged", () => {
    // given
    const text = "plain output\nsecond line"

    // when
    const result = stripAnsi(text)

    // then
    expect(result).toBe(text)
  })
})
