import { expect, test } from "bun:test"
import { decideCommand } from "./decide"
import { normalizeAgreementText } from "./format"
import { parseAgreementRecord } from "./record"
import { canonicalInput, decode } from "./row-fields"

test.each([
  'Write  "  "   exactly.',
  "Write `a  b`  or “c  d”",
  'Say "a  b" or "c  d".',
  'Write "He said \\"a  b\\" and  left."',
  'Write “He said "a  b" and  left.”',
  'Write "He said “a  b” and  left."',
  "Preserve “He said “yes” then  left.”",
  "Replace “x “y”  z” with “x “y” z”.",
  'Use `say "a  b"` then "c  d".',
  'Don\'t replace "a  b".',
  'Write a lone \' before "a  b".',
  'Replace "a  b" with "a b" on 6" labels.',
  'On 6" labels, replace "a  b" with "a b".',
  "Use `a  b` before a lone `.",
  "After a lone `, replace `a  b` with `a b`.",
  "Keep ``a  b`` unchanged.",
  "Replace `a  b` with `a b`.",
  "After ” keep “a  b”.",
  'End a statement with a lone " or `.',
  "Keep [x].",
  "Use etc.",
])("commands and extraction preserve spacing in %j", (text) => {
  // given
  const record = { action: "reaffirm", id: "0123456789", date: "2026-01-01" }
  for (const input of [text, text + " [until 2099-01-01]"]) {
    // when
    const added = decideCommand([], { op: "add", text: input, scope: "project" }, 1)
    const extracted = parseAgreementRecord({ ...record, text: input }, 0)
    // then
    expect(added.ops[0]).toMatchObject({ text: input })
    expect(extracted).toMatchObject({ text: input })
    expect(normalizeAgreementText(input)).toBe(normalizeAgreementText(input.replace(/ +/g, " ")))
  }
})

test("unmatched opening quotes are cheap to clean before length validation", () => {
  // given
  const input = "Say " + "“".repeat(16_000)
  // when
  const start = performance.now()
  const result = canonicalInput(input)
  const elapsed = performance.now() - start
  // then
  expect(result).toBe(input)
  expect(elapsed).toBeLessThan(50)
})

test.each([
  ['Replace "a  b" with "a b"', 'Replace "a  b" with "a b"'],
  ["A  B\t C\n D\u200b  E", "A  B  C  D  E"],
  ["A\r\nB\u2028C\u2029D", "A B C D"],
  ['Read [about "two  spaces"]…', 'Read [about "two  spaces"]…'],
  ["Ask\t[until 2099-01-01].", "Ask [until 2099-01-01]"],
  ["Ask [until 2099-01-01]\u200b.", "Ask [until 2099-01-01]"],
  ['Ask\t[about "docs"]!', 'Ask [about "docs"]'],
])("%j is cleaned to %j however often it passes", (given, expected) => {
  // given / when
  const once = canonicalInput(given)
  // then
  expect(once).toBe(expected)
  expect(canonicalInput(once)).toBe(expected)
})

test("random input has one meaning after any number of passes", () => {
  // given
  const parts = [
    "Ask",
    " ",
    "  ",
    "\t",
    "\n",
    "\u200b",
    ".",
    "!",
    "…",
    '"',
    '"a  b"',
    "`",
    "“",
    "”",
    "\\",
    " [about ",
    ' [about "docs"]',
    ' [except "a\tb" "c"]',
    " [until 2099-01-01]",
    " [until ",
    "]",
  ]
  let seed = 7
  const next = () => (seed = (seed * 48271) % 2147483647)
  for (let run = 0; run < 20_000; run++) {
    const text = Array.from({ length: 1 + (next() % 7) }, () => parts[next() % parts.length]).join("")
    // when
    let once
    try {
      once = canonicalInput(text)
    } catch (error) {
      expect(error).toBeInstanceOf(TypeError)
      continue
    }
    // then
    expect(canonicalInput(once)).toBe(once)
    expect(decode(once)).toEqual(decode(canonicalInput(once)))
  }
})
