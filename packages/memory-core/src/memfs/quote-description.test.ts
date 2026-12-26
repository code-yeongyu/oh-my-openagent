import { describe, expect, test } from "bun:test"
import { parse } from "yaml"

import { describeFrontmatterViolation } from "./frontmatter-validation"
import { quoteUnsafeDescription } from "./quote-description"

const note = (value: string, newline = "\n") =>
  ["---", `description: ${value}`, "kind: note", "---", "description: the body: stays", ""].join(newline)

describe("quoteUnsafeDescription (#17959)", () => {
  test.each([
    "Topic (2026-12-24) - working brief: step-1 objective",
    "Ports #1 and #2: which is which",
    'He said "no": twice',
    "C:\\notes: where they are",
    "@team: who owns what",
    "ends with a colon:",
  ])("#given the plain description %s #then it is quoted and reads the same", (value) => {
    for (const newline of ["\n", "\r\n"]) {
      const quoted = quoteUnsafeDescription(note(value, newline))

      expect(quoted).toBe(note(JSON.stringify(value), newline))
      expect(describeFrontmatterViolation(quoted ?? "")).toBeNull()
      expect(parse(quoted?.split("---")[1] ?? "")).toEqual({ description: value, kind: "note" })
    }
  })

  test.each([
    ["a safe description", note("Where the notes are")],
    ["one that is quoted", note('"brief: step 1"')],
    ["one whose quotes do not close", note('"brief": step 1')],
    ["a block scalar", note("|")],
    ["two descriptions", "---\ndescription: a: b\ndescription: c: d\n---\nx\n"],
    ["no frontmatter", "description: a: b\n"],
  ])("#given %s #then nothing is changed", (_, content) => {
    expect(quoteUnsafeDescription(content)).toBeUndefined()
  })
})
