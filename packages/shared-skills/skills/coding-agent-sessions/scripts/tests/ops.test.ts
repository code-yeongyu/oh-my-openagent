// The SDK boundary: refusals come back as typed error results, relative dates follow the injected clock, and
// transcript.read returns whole events from one end of the file with their byte offsets.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sessionsGet, sessionsList, sessionsSearch } from "../src/ops.ts"
import type { Runtime } from "../src/runtime.ts"
import { transcriptRead } from "../src/transcript-read.ts"
import { connect } from "../sdk.ts"
import { type JsonMap, writeJsonl } from "./support/fixture-core.ts"

let home = ""
const NOW = Date.UTC(2026, 10, 29, 12)
const runtime = (): Runtime => ({
  env: { home, get: () => undefined },
  exec: async () => undefined,
  nowMs: () => NOW,
  defaultWorkers: 4,
})

function claudeSession(id: string, stamp: string, prompts: readonly string[]): void {
  const rows: JsonMap[] = prompts.map((prompt) => ({
    sessionId: id,
    type: "user",
    timestamp: stamp,
    cwd: "/tmp/work",
    content: prompt,
  }))
  writeJsonl(join(home, ".claude", "transcripts", `${id}.jsonl`), rows)
}

beforeEach(() => {
  home = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "cas-ops-"))
})

afterEach(() => rmSync(home, { recursive: true, force: true }))

describe("refusals are results with a code and a next action", () => {
  test.each([
    ["a comma-joined source", { source: ["senpi,opencode"] }, "invalid_input"],
    ["an unknown source", { source: ["no-such-agent"] }, "unknown_source"],
    ["a since that is not a date", { since: "last tuesday" }, "invalid_input"],
    ["a negative limit", { limit: -1 }, "invalid_input"],
  ])("%s", async (_name, input, code) => {
    const result = await sessionsList(input, runtime())
    expect(result.kind === "error" ? result.error.code : "ok").toBe(code)
    expect(result.kind === "error" ? result.error.next_action.length > 0 : false).toBe(true)
  })

  test("search with only blank queries is empty_query, get with no id is invalid_input", async () => {
    const search = await sessionsSearch({ query: ["  "] }, runtime())
    const get = await sessionsGet({ session: [] }, runtime())
    expect([search.kind === "error" ? search.error.code : "ok", get.kind === "error" ? get.error.code : "ok"]).toEqual([
      "empty_query",
      "invalid_input",
    ])
  })
})

describe("connect()", () => {
  test("the client's session handle reads the details and the newest events of one session through the injected runtime", async () => {
    // given
    claudeSession("handle-1", "2026-11-29T08:00:00Z", ["first ask", "second ask"])
    const cas = connect(runtime())

    // when
    const handle = cas.session("handle-1", { source: ["claude"] })
    const [detail, tail] = await Promise.all([handle.get(), handle.tail(4096)])

    // then
    expect(detail.kind === "ok" ? detail.results.map((result) => result.prompts) : []).toEqual([
      { first_user_message: "first ask", last_user_message: "second ask" },
    ])
    expect(tail.kind === "ok" ? tail.events.length : 0).toBe(2)
  })
})

describe("relative dates", () => {
  test("since 1d keeps yesterday and today by the injected clock, not the wall clock", async () => {
    // given
    claudeSession("today", "2026-11-29T08:00:00Z", ["a"])
    claudeSession("yesterday", "2026-11-28T08:00:00Z", ["b"])
    claudeSession("older", "2026-11-26T08:00:00Z", ["c"])

    // when
    const result = await sessionsList({ source: ["claude"], since: "1d" }, runtime())

    // then
    expect(result.kind === "ok" ? result.results.map((row) => row.id) : []).toEqual(["today", "yesterday"])
  })
})

describe("transcript.read", () => {
  const prompts = Array.from({ length: 40 }, (_, index) => `prompt number ${index}`)

  test("tail returns the newest whole events that fit, each with its byte offset", async () => {
    // given
    claudeSession("long", "2026-11-29T08:00:00Z", prompts)

    // when
    const result = await transcriptRead({ source: ["claude"], session: "long", maxBytes: 400 }, runtime())

    // then
    if (result.kind === "error") throw new Error(result.error.message)
    const contents = result.events.map((event) => JSON.stringify(event.record))
    expect(contents.at(-1)).toContain("prompt number 39")
    expect(result.truncated).toBe(true)
    expect(result.range.end_byte).toBe(result.range.file_bytes)
    const file = await Bun.file(result.path).bytes()
    for (const event of result.events)
      expect(file[event.byte - 1] === undefined || file[event.byte - 1] === 10).toBe(true)
  })

  test("head returns the oldest whole events and stops before a cut line", async () => {
    // given
    claudeSession("long", "2026-11-29T08:00:00Z", prompts)

    // when
    const result = await transcriptRead({ source: ["claude"], session: "long", from: "head", maxBytes: 400 }, runtime())

    // then
    if (result.kind === "error") throw new Error(result.error.message)
    expect(result.events[0]?.byte).toBe(0)
    expect(JSON.stringify(result.events[0]?.record)).toContain("prompt number 0")
    expect(result.range.end_byte).toBeLessThanOrEqual(400)
  })

  test("path reads that file alone: a transcript outside every store is still sliced", async () => {
    // given
    const path = join(home, "loose", "exported.jsonl")
    writeJsonl(path, [{ type: "user", content: "exported prompt" }])

    // when
    const result = await transcriptRead({ path, from: "head" }, runtime())

    // then
    if (result.kind === "error") throw new Error(result.error.message)
    expect(result.session).toBeNull()
    expect(result.events.map((event) => event.record)).toEqual([{ type: "user", content: "exported prompt" }])
  })

  test("passing both session and path, or neither, is invalid_input", async () => {
    const both = await transcriptRead({ session: "a", path: "/tmp/a.jsonl" }, runtime())
    const neither = await transcriptRead({}, runtime())
    expect([
      both.kind === "error" ? both.error.code : "ok",
      neither.kind === "error" ? neither.error.code : "ok",
    ]).toEqual(["invalid_input", "invalid_input"])
  })

  test("an id prefix shared by two sessions is ambiguous; a missing id is not found", async () => {
    // given
    claudeSession("dup-a", "2026-11-29T08:00:00Z", ["a"])
    claudeSession("dup-b", "2026-11-29T09:00:00Z", ["b"])

    // when
    const ambiguous = await transcriptRead({ source: ["claude"], session: "dup" }, runtime())
    const missing = await transcriptRead({ source: ["claude"], session: "nope" }, runtime())

    // then
    expect([
      ambiguous.kind === "error" ? ambiguous.error.code : "ok",
      missing.kind === "error" ? missing.error.code : "ok",
    ]).toEqual(["ambiguous_session", "session_not_found"])
  })
})
