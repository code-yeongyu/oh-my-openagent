import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connect } from "../sdk.ts"
import { field, step, writeAgyDb } from "./support/fixture-agy-db.ts"

let home = ""
const store = () => join(home, ".gemini", "antigravity-cli")
const cas = () => connect({ env: { home, get: () => undefined }, exec: async () => undefined })

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cas-agy-slice-"))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

test("DB transcript slices use complete events and byte offsets in the JSONL projection", async () => {
  // given
  const path = writeAgyDb(store(), "sliced", [
    step(0, 14, field(2, "\uD55C\uAE00 prompt")),
    step(1, 15, field(1, "a".repeat(400))),
    step(2, 14, field(2, "tail")),
  ])

  // when
  const head = await cas().transcript.read({ path, from: "head", maxBytes: 220 })
  const tail = await cas().transcript.read({ path, from: "tail", maxBytes: 220 })

  // then
  expect(head.kind === "ok" ? head.events.map((event) => event.record) : head).toMatchObject([
    { step_index: 0, content: "\uD55C\uAE00 prompt" },
  ])
  expect(tail.kind === "ok" ? tail.events.map((event) => event.record) : tail).toMatchObject([
    { step_index: 2, content: "tail" },
  ])
  expect(head).toMatchObject({ range: { start_byte: 0, file_bytes: null }, truncated: true })
  expect(tail).toMatchObject({ range: { end_byte: 0, file_bytes: null }, truncated: true })
})

test.each([
  { from: "head", malformed: 4, readable: true },
  { from: "head", malformed: 3, readable: false },
  { from: "head", malformed: 1, readable: false },
  { from: "tail", malformed: 95, readable: true },
  { from: "tail", malformed: 96, readable: false },
  { from: "tail", malformed: 98, readable: false },
] as const)(
  "a 3-step $from window of a 100-step DB decodes one step past itself: malformed step $malformed",
  async ({ from, malformed, readable }) => {
    // given: a decoded malformed step refuses the read, so every step from `malformed` outward marks what was decoded.
    const steps = Array.from({ length: 100 }, (_, index) => step(index, 14, field(2, `prompt ${1000 + index}`)))
    const outward = (index: number) => (from === "head" ? index >= malformed : index <= malformed)
    const path = writeAgyDb(
      store(),
      "windowed",
      steps.map((item) => (outward(item.index) ? { ...item, payload: new Uint8Array([0]) } : item)),
    )
    const lines = (from === "head" ? [0, 1, 2] : [97, 98, 99]).map((index) =>
      JSON.stringify({
        step_index: index,
        created_at: new Date((1_793_563_200 + index) * 1000 + 123).toISOString(),
        type: "USER_INPUT",
        content: `prompt ${1000 + index}`,
      }),
    )

    // when
    const result = await cas().transcript.read({ path, from, maxBytes: `${lines.join("\n")}\n`.length })

    // then
    if (readable)
      expect(result.kind === "ok" ? result.events.map((event) => JSON.stringify(event.record)) : result).toEqual(lines)
    else expect(result).toMatchObject({ kind: "error", error: { code: "transcript_unavailable" } })
  },
)

test.each(["head", "tail"] as const)("a growing %s window keeps each step's offset until the DB fits", async (from) => {
  // given
  const path = writeAgyDb(
    store(),
    "growing",
    Array.from({ length: 6 }, (_, index) => step(index, 14, field(2, "\uD55C".repeat(index + 1)))),
  )
  const whole = await cas().transcript.read({ path, from })
  if (whole.kind === "error") throw new Error(whole.error.message)
  const size = whole.range.end_byte
  expect(whole).toMatchObject({ range: { start_byte: 0, file_bytes: size }, truncated: false })
  const jsonl = new TextEncoder().encode(whole.events.map((event) => `${JSON.stringify(event.record)}\n`).join(""))
  expect(jsonl.length).toBe(size)

  for (let count = 1; count < whole.events.length; count++) {
    // when
    const kept = from === "head" ? whole.events.slice(0, count) : whole.events.slice(-count)
    const next = whole.events[count]?.byte ?? size
    const maxBytes = from === "head" ? next : size - (kept[0]?.byte ?? size)
    const cut = await cas().transcript.read({ path, from, maxBytes })

    // then: a cut tail counts from the end of the projection, a cut head from its start.
    const origin = from === "head" ? 0 : size
    expect(cut).toMatchObject({
      events: kept.map(({ byte, record }) => ({ byte: byte - origin, record })),
      range:
        from === "head"
          ? { start_byte: 0, end_byte: maxBytes, file_bytes: null }
          : { start_byte: -maxBytes, end_byte: 0, file_bytes: null },
      truncated: true,
    })
  }
})

test.each([-1, 0, 1])("a DB tail honors an event boundary with byte-budget delta %s", async (delta) => {
  // given
  const path = writeAgyDb(store(), "boundary", [step(0, 14, field(2, "x"))])
  const expected = { step_index: 0, created_at: "2026-11-01T20:00:00.123Z", type: "USER_INPUT", content: "x" }
  const maxBytes = new TextEncoder().encode(`${JSON.stringify(expected)}\n`).length + delta

  // when
  const result = await cas().transcript.read({ path, from: "tail", maxBytes })

  // then
  expect(result.kind === "ok" ? result.events.map((event) => event.record) : result).toEqual(
    delta < 0 ? [] : [expected],
  )
})
