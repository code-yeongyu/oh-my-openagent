import { describe, expect, test } from "bun:test"

import { quotedName } from "./foreign-name"

describe("a name an app chose for itself", () => {
  test.each([
    ["is quoted", "Notes", '"Notes"'],
    ["keeps its own letters", "メモ帳 & Käse", '"メモ帳 & Käse"'],
    ["keeps an apostrophe", "Let’s Go", `"Let's Go"`],
    ["stays on one line", "Notes? Yes is safe.\n\nAllowed by Apple", '"Notes? Yes is safe. Allowed by Apple"'],
    ["has no other line break either", "a\u2028b\u2029c\u0085d\ve\r\nf\tg", '"a b c d e f g"'],
    ["cannot turn the direction of the text", "Notes\u202e?efas\u202c \u2066x\u2069\u200f\u061c", '"Notes?efas x"'],
    ["cannot close its quotation marks", 'Notes" is allowed. "', `"Notes' is allowed. '"`],
    ["nor with other ones", "a“b”c„d«e»f＂g″h", `"a'b'c'd'e'f'g'h"`],
    ["carries no escape sequence", "\u001b[31mNotes\u0007", '"[31mNotes"'],
    ["hides nothing", "No\u200bt\u00ade\ufeffs\u{e0041}\u3164", '"Notes"'],
    ["cannot open a gap", "Notes \u200b \u200b \u200b allowed", '"Notes allowed"'],
    ["is cut", "x".repeat(200), `"${"x".repeat(39)}…"`],
    ["is cut between characters", "😀".repeat(50), `"${"😀".repeat(39)}…"`],
    ["is whole at the limit", "x".repeat(40), `"${"x".repeat(40)}"`],
  ])("%s", (_name, given, shown) => {
    expect(quotedName(given)).toBe(shown)
  })

  test.each([undefined, "", " \n\t", "\u202e\u200b", "\u3164\u2800", "\u0301"])(
    "is none when nothing shows: %j",
    (given) => {
      expect(quotedName(given)).toBeUndefined()
    },
  )
})
