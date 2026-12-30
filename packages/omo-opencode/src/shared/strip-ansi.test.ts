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

  test("#given ST-terminated OSC 8 hyperlinks #when stripping ANSI escapes #then the visible labels stay", () => {
    // given
    const link1 = "\x1b]8;;https://example.com\x1b\\Example\x1b]8;;\x1b\\"
    const link2 = "\x1b]8;id=1;https://docs.example.com\x1b\\\x1b[34mDocs\x1b[0m\x1b]8;;\x1b\\"
    const text = `See ${link1} and ${link2}`

    // when
    const result = stripAnsi(text)

    // then
    expect(result).toBe("See Example and Docs")
  })

  test("#given BEL- and 8-bit ST-terminated OSC 8 hyperlinks #when stripping ANSI #then the labels stay", () => {
    // given
    const text = "\x1b]8;;https://a.example\x07Alpha\x1b]8;;\x07 / \x1b]8;;https://b.example\x9cBeta\x1b]8;;\x9c"

    // when
    const result = stripAnsi(text)

    // then
    expect(result).toBe("Alpha / Beta")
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
