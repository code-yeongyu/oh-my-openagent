import { expect, test } from "bun:test"
import { canonicalInput, decode, encode, ended } from "./row-fields"
import { decideCommand, decideMessage } from "./decide"
import { appendLog, line, parseLog, type Op } from "./ops"
import { draw } from "./picture"
import { project, episodes } from "./project"
import { parseMemoryFile } from "../memfs"
import { parseAgreementsLedger } from "./format"

const options = { limit: 1, threshold: 1 }
const request = {
  op: "instruction",
  text: "Check",
  scope: "global",
  sentAt: 1,
  source: { sessionId: "s", messageId: "m" },
} as const
const id = "0123456789"

test.each([
  '[about  "x"] [until 2027-01-10]',
  '[except "a"] [about "b"]',
  '[about "x"] [about "y"]',
  '[about "\\u0078"]',
  '[about "<x>"]',
  "[until standing]",
  "[until 2027-02-29]",
  ' [except "x"]',
])("malformed group %s stays literal", (ending) => {
  // given
  const text = "Check " + ending
  // when / then
  expect(decode(text)).toEqual({ text })
})
test("canonical fields have separate Unicode limits and survive JSON punctuation", () => {
  // given
  const text = "𐐀".repeat(240)
  const about = "묻".repeat(120)
  const except = ["말".repeat(80), 'x] " \\ <!--\n\u2029', "y -->"]
  // when
  const row = encode({ text, about, except, until: "standing" })
  // then
  expect(row).not.toMatch(/[<>\n\u2029]/)
  expect(decode(row)).toEqual({ text, about, except })
  for (const invalid of [
    { text: text + "a" },
    { about: about + "a" },
    { except: [...except, "a"] },
    { except: ["a".repeat(81)] },
    { until: "2027-02-29" },
  ])
    expect(() => encode({ text, ...invalid })).toThrow()
})

test("a change to just one field creates a distinct rule even at the last punctuation", () => {
  // given
  const fields = { text: "Check", about: "docs", except: ["drafts"], until: "2030-01-01" }
  const ops: Op[] = []
  const bare: string[] = []
  // when
  for (const variant of [
    fields,
    { ...fields, about: "docs!" },
    { ...fields, except: ["drafts!"] },
    { ...fields, until: "2030-01-02" },
    { text: "Check", about: "docs" },
    { text: "Check", about: "docs!" },
  ]) {
    const text = encode(variant)
    bare.push("- [project] " + text)
    ops.push(...decideMessage(ops, { ...request, text }, { ...options, limit: 6 }).ops)
  }
  // then
  expect(parseAgreementsLedger(bare.join("\n")).items).toHaveLength(5)
  expect(project(ops, options).rows).toHaveLength(6)
  expect(new Set(ops.flatMap((o) => ("id" in o ? [o.id] : []))).size).toBe(6)
})

test("an end affects readers, never the projection or the decision clock", () => {
  // given
  const now = Date.parse("2028-03-01T00:00Z")
  const text = "Old [until 2028-02-29]"
  const rule = { op: "add", t: 0, id, text, scope: "global" } as const
  const view = project([rule, { op: "breach", base: 0, t: 1, id, key: "count" }], options)
  // when / then
  for (const row of [rule, { text: "Old [until 2028-03-01T09:00+09:00]" }]) {
    expect(ended(row, now - 1)).toBe(false)
    expect(ended(row, now)).toBe(true)
  }
  expect(episodes(view, now - 1)).toHaveLength(1)
  expect(episodes(view, now)).toEqual([])
  expect(view.rows).toHaveLength(1)
  expect(decideMessage([rule], request, { ...options, now: now - 1 }).outcome).toBe("refuse")
  expect(decideMessage([rule], request, { ...options, now }).outcome).toBe("new")
  expect(decideMessage([rule], { ...request, text }, { ...options, now }).outcome).toBe("again")
  expect(() => decideCommand([rule], { op: "restore", id }, now)).toThrow()
  expect(() => decideCommand([], { op: "add", text, scope: "global" }, now)).toThrow()
  expect(parseAgreementsLedger(parseMemoryFile(draw(undefined, [rule], 1, now)).body).items).toHaveLength(0)
})

test("a known person gets separate canonical provenance for each message operation, never an agent", () => {
  // given
  const ops: Op[] = []
  const speaker = "person:fixture"
  const original = { ...request, speaker }
  // when
  const first = decideMessage([], original, options)
  const target = first.ops.find((op) => "id" in op)?.id
  if (!target) throw new Error("missing target")
  ops.push(...first.ops, ...decideMessage(first.ops, { ...original, sentAt: 2 }, options).ops)
  for (const [i, op] of (["breach", "propose"] as const).entries())
    ops.push(...decideMessage(ops, { ...original, op, id: target, reason: "Check", sentAt: 3 + i }, options).ops)
  // then
  const actions = ops.filter((o) => o.op !== "used").map((o) => o.op)
  expect(actions).toEqual(["new", "source", "again", "source", "breach", "source", "propose", "source"])
  const agent = decideMessage([], { ...request, speaker: "agent" }, options)
  expect(agent.ops).toEqual(first.ops.filter((o) => o.op !== "source"))
  const log = appendLog("", ops)
  expect(log.split("\n").filter(Boolean)).toEqual([...new Set(ops.map(line))])
  expect(parseLog(log).bad).toEqual([])
  const stripped = ops.filter((o) => o.op !== "source")
  expect(stripped.filter((o) => o.op !== "used").map(line)).toEqual([
    JSON.stringify({ op: "new", t: 1, key: '["m",1]', id: target, text: "Check", scope: "global" }),
    JSON.stringify({ op: "again", t: 2, key: '["m",2]', id: target, text: "Check", scope: "global" }),
    JSON.stringify({ op: "breach", t: 3, key: '["m",3]', id: target, text: "Check", base: 0 }),
    JSON.stringify({ op: "propose", t: 4, key: '["m",4]', id: target, reason: "Check" }),
  ])
  expect(project(ops, options)).toEqual(project(stripped, options))
  const orphan: Op = { op: "source", id: target, t: 99, key: "missing", speaker }
  const command = { op: "retire", id: target } as const
  expect(decideCommand([...ops, orphan], command, 5)).toEqual(decideCommand(stripped, command, 5))
  expect(draw(undefined, ops)).toEqual(draw(undefined, stripped))
  expect(first.ops.map(line)[1]).toBe(JSON.stringify({ op: "source", t: 1, key: '["m",1]', id: target, speaker }))
})

test.each(["about", "until", "except"])("an unfinished [%s cannot swallow an end", (part) => {
  // given
  const text = "Do not print [" + part
  for (const about of [undefined, "docs"]) {
    const fields = { text, about, until: "2020-01-01" }
    // when
    let encoded
    try {
      encoded = encode(fields)
    } catch (error) {
      expect(error).toBeInstanceOf(TypeError)
      continue
    }
    // then
    expect(decode(encoded)).toEqual(fields)
    expect(() => decideCommand([], { op: "add", text: encoded, scope: "global" }, Date.parse("2021-01-01"))).toThrow()
  }
})

test("a breach changes just the imperative, including when it supplies a different suffix", () => {
  // given
  const fields = { about: "publishing", except: ["docs"], until: "2099-01-02" }
  const rule = { ...request, text: encode({ text: "Confirm", ...fields }) }
  const initial = decideMessage([], rule, options).ops
  const id = initial.find((op) => "id" in op)?.id
  if (!id) throw Error("missing rule")
  const quoted = `Explain "${rule.text}".`
  for (const [text, expected] of [
    ["Always confirm", "Always confirm"],
    ['Always confirm [about "other"]', "Always confirm"],
    [quoted, quoted],
    [rule.text + " in context", rule.text + " in context"],
    [rule.text + "…", rule.text + "…"],
    [rule.text + ".", "Confirm"],
    [encode({ text: "x".repeat(240), ...fields }) + ".", "x".repeat(240)],
    [rule.text + '!? [about "other"]', "Confirm"],
  ]) {
    // when
    const result = decideMessage(initial, { op: "breach", id, text, source: request.source, sentAt: 2 }, options)
    // then
    const row = project([...initial, ...result.ops], options).rows[0]
    expect(result.ops[0]).toMatchObject({ text: encode({ text: expected, ...fields }) })
    expect(decode(row?.text ?? "")).toEqual({ text: expected, ...fields })
    expect(ended(row ?? { text: "" }, Date.parse("2100-01-01"))).toBe(true)
  }
})

test("a submillisecond end holds through the last representable instant before it", () => {
  // given
  const row = { text: "Check [until 2028-03-01T00:00:00.0009Z]" }
  const now = Date.parse("2028-03-01T00:00Z")
  // when / then
  expect(ended(row, now)).toBe(false)
  expect(ended(row, now + 1)).toBe(true)
  expect(ended({ text: "Check [until 2028-03-01T00:00:00.001000Z]" }, now + 1)).toBe(true)
})

test("canonical JSON escapes invisible and control characters without changing literal escapes", () => {
  // given
  const fields = { text: "Check", about: "a\u200b\u200c\ufe0f\u{e0100}", except: ["a\t\n\b\\n\u0000\u007f"] }
  // when
  const stored = encode(fields)
  // then
  expect(stored).toBe(
    'Check [about "a\\u200b\\u200c\\ufe0f\\udb40\\udd00"] [except "a\\u0009\\u000a\\u0008\\\\n\\u0000\\u007f"]',
  )
  expect(decode(stored)).toEqual(fields)
  for (const about of ["a\u200cb", "a\tb!", "a\nb!"]) {
    const text = `Check [about "${about}"] [until 2099-01-01]`
    const expected = encode({ text: "Check", about, until: "2099-01-01" })
    expect(decode(text)).toEqual({ text })
    expect(decideCommand([], { op: "add", text, scope: "global" }, 1).ops[0]).toMatchObject({ text: expected })
    expect(decideMessage([], { ...request, text }, options).ops[0]).toMatchObject({ text: expected })
  }
})

test("seventh seeds 21 and 26, eighth seed 16: breaches keep one suffix with or without the log", () => {
  // given
  const verified = "Verify [until 2099-01-01]"
  const original = "Ask [until 2099-01-01]"
  const start = decideMessage([], { ...request, text: original }, options).ops
  const id = start.find((op) => "id" in op)?.id
  if (!id) throw Error("missing rule")
  const breach = (ops: readonly Op[], text: string, sentAt: number) => {
    const source = { sessionId: "s", messageId: String(sentAt) }
    return decideMessage(ops, { op: "breach", id, text, sentAt, source }, options).ops
  }
  const known = [...start, ...breach(start, "Verify", 2)]
  const copy: Op[] = [{ op: "seen", t: 0, id, text: verified, scope: "global", by: "agent", n: 1 }]
  const invalid = ["Watch [about", "Watch [except", "Watch [until"]
  for (const next of [...invalid, verified + "!?", original + ".", original + "．！？", original + "。"]) {
    const text = next.startsWith(original) ? original : verified
    for (const prior of [known, copy]) {
      // when
      const merged = [...breach(prior, next, 3), ...new Set([...prior, ...known])]
      const add = decideCommand(merged, { op: "add", text, scope: "global" }, 4)
      // then
      expect(project(merged, options).rows).toMatchObject([{ id, text, n: 2 }])
      expect(add.outcome).toBe("restore")
      expect(project([...merged, ...add.ops], options).rows).toMatchObject([{ id, text, by: "human", n: 2 }])
    }
  }
})

test.each([
  ['Replace "a  b" with "a b"', 'Replace "a  b" with "a b"'],
  ['Write  "  "   exactly.', 'Write "  " exactly.'],
  ["Write `a  b`  or “c  d”", "Write `a  b` or “c  d”"],
  ['Read [about "two  spaces"]…', 'Read [about "two  spaces"]…'],
  ["Ask\t[until 2099-01-01].", "Ask [until 2099-01-01]"],
  ["Ask [until 2099-01-01]\u200b.", "Ask [until 2099-01-01]"],
  ['Ask\t[about "docs"]!', 'Ask [about "docs"]'],
])("%j is cleaned to %j however often it passes", (given, expected) => {
  expect(canonicalInput(given)).toBe(expected)
  expect(canonicalInput(canonicalInput(given))).toBe(expected)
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
