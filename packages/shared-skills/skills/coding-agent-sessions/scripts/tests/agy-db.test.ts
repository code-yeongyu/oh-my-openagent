import { afterEach, beforeEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { connect } from "../sdk.ts"
import { field, message, step, writeAgyDb } from "./support/fixture-agy-db.ts"
import { writeDb } from "./support/fixture-core.ts"
import { writeAgyStore, writeAgyTranscript } from "./support/fixture-harness.ts"

let home = ""
const store = () => join(home, ".gemini", "antigravity-cli")
const cas = () => connect({ env: { home, get: () => undefined }, exec: async () => undefined })

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cas-agy-db-"))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

test("DB-only conversations expose ordered prompts, text, thinking and tool output through the SDK", async () => {
  // given: insertion order differs from step order, and the middle prompt must remain searchable.
  const path = writeAgyDb(store(), "db-only", [
    step(6, 14, message(field(3, field(1, "last")), field(3, field(1, "prompt")))),
    step(0, 14, field(2, "first prompt")),
    step(2, 14, field(2, "middle needle")),
    step(
      1,
      15,
      message(
        field(1, "answer"),
        field(3, "reasoning"),
        field(7, message(field(2, "read_file"), field(3, '{"path":"synthetic.txt"}'))),
        field(7, message(field(2, "write_file"), field(3, "{}"))),
      ),
    ),
    step(3, 132, field(1, field(2, "tool output"))),
    step(4, 101, field(1, "system note")),
    step(5, 23, message(field(5, "checkpoint note"), field(30, field(1, "file-a")), field(30, field(1, "file-b")))),
  ])

  // when
  const found = await cas().sessions.search({ source: ["agy"], query: ["middle needle"] })
  const detail = await cas().sessions.get({ source: ["agy"], session: ["db-only"] })

  // then
  expect(found.kind === "ok" ? found.results.map((row) => [row.id, row.path]) : found).toEqual([["db-only", path]])
  expect(detail.kind === "ok" ? detail.results[0]?.events : detail).toMatchObject([
    { step_index: 0, type: "USER_INPUT", content: "first prompt", created_at: "2026-11-01T20:00:00.123Z" },
    {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      content: "answer",
      thinking: "reasoning",
      tool_calls: [
        { name: "read_file", args: { path: "synthetic.txt" } },
        { name: "write_file", args: {} },
      ],
    },
    { step_index: 2, type: "USER_INPUT", content: "middle needle" },
    { step_index: 3, type: "GENERIC", content: "tool output" },
    { step_index: 4, type: "SYSTEM_MESSAGE", content: "system note" },
    { step_index: 5, type: "CHECKPOINT", content: "checkpoint note\nfile-a\nfile-b" },
    { step_index: 6, type: "USER_INPUT", content: "last\nprompt" },
  ])
})

test("catalog metadata survives when prompts fall back to the conversation DB", async () => {
  // given
  writeAgyStore(store(), [{ id: "catalogued", prompts: [], workspace: "file:///tmp/synthetic-work" }])
  rmSync(join(store(), "brain"), { recursive: true })
  const path = writeAgyDb(store(), "catalogued", [step(0, 14, field(2, "from DB"))])

  // when
  const result = await cas().sessions.list({ source: ["agy"] })

  // then
  expect(result.kind === "ok" ? result.results : result).toMatchObject([
    { id: "catalogued", path, cwd: "/tmp/synthetic-work", first_user_message: "from DB" },
  ])
})

test("an existing brain transcript wins over a different conversation DB", async () => {
  // given
  writeAgyTranscript(store(), "both", ["from brain"])
  writeAgyDb(store(), "both", [step(0, 14, field(2, "from DB"))])

  // when
  const result = await cas().sessions.get({ source: ["agy"], session: ["both"] })

  // then
  expect(result.kind === "ok" ? result.results[0]?.events : result).toMatchObject([
    { content: "from brain" },
    { content: "synthetic answer" },
  ])
})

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
  expect(head.kind === "ok" && head.truncated).toBe(true)
  expect(tail.kind === "ok" && tail.range.start_byte > 220).toBe(true)
})

test.each([
  { label: "truncated wire", type: 14, payload: new Uint8Array([0x9a, 1, 100, 1]) },
  { label: "field zero", type: 14, payload: new Uint8Array([0, 1]) },
  { label: "unknown step", type: 999, payload: step(0, 999, field(1, "unknown")).payload },
  { label: "invalid UTF-8", type: 14, payload: step(0, 14, field(2, new Uint8Array([255]))).payload },
  { label: "wrong body wire", type: 14, payload: message(field(1, 14), field(19, 42)) },
  { label: "unknown planner fields", type: 15, payload: step(0, 15, field(99, "not text")).payload },
  { label: "type mismatch", type: 14, payload: step(0, 15, field(1, "answer")).payload },
  {
    label: "conflicting singular types",
    type: 14,
    payload: message(field(1, 14), field(1, 999), field(19, field(2, "ok"))),
  },
  {
    label: "singular field repeated with fixed wire",
    type: 14,
    payload: message(field(1, 14), new Uint8Array([13, 1, 0, 0, 0]), field(19, field(2, "ok"))),
  },
  {
    label: "duplicate singular text with invalid UTF-8",
    type: 14,
    payload: step(0, 14, message(field(2, "ok"), field(2, new Uint8Array([255])))).payload,
  },
  {
    label: "user parts without text",
    type: 14,
    payload: step(0, 14, message(field(3, field(99, "x")), field(3, field(99, "y")))).payload,
  },
  {
    label: "output parts without text",
    type: 132,
    payload: step(0, 132, message(field(1, field(99, "x")), field(1, field(99, "y")))).payload,
  },
  {
    label: "empty user parts",
    type: 14,
    payload: step(0, 14, message(field(3, field(1, "")), field(3, field(1, "")))).payload,
  },
  {
    label: "empty output parts",
    type: 132,
    payload: step(0, 132, message(field(1, field(2, "")), field(1, field(2, "")))).payload,
  },
  {
    label: "empty checkpoint parts",
    type: 23,
    payload: step(0, 23, message(field(5, ""), field(30, field(1, "")), field(30, field(1, "")))).payload,
  },
])("unknown or malformed DB payload refuses transcript reading: $label", async ({ type, payload }) => {
  // given
  const path = writeAgyDb(store(), "malformed", [{ index: 0, type, payload }])

  // when
  const result = await cas().transcript.read({ path })
  const detail = await cas().sessions.get({ source: ["agy"], session: ["malformed"] })

  // then
  expect(result).toMatchObject({ kind: "error", error: { code: "transcript_unavailable" } })
  expect(detail).toMatchObject({ kind: "error", error: { code: "transcript_unavailable" } })
})

test("a recognized zero-step DB remains a successful empty session", async () => {
  // given
  writeAgyDb(store(), "empty", [])

  // when
  const result = await cas().sessions.get({ source: ["agy"], session: ["empty"] })

  // then
  expect(result).toMatchObject({ kind: "ok", results: [{ events: [] }] })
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

test("a catalog ID cannot redirect DB fallback outside the conversation directory", async () => {
  // given
  const outside = writeAgyDb(home, "outside", [step(0, 14, field(2, "outside-only-secret"))])
  const id = relative(join(store(), "conversations"), outside).slice(0, -3)
  writeDb(join(store(), "conversation_summaries.db"), [
    "CREATE TABLE conversation_summaries (conversation_id TEXT, step_count INTEGER, last_modified_time TEXT, workspace_uris TEXT, agent_name TEXT, parent_conversation_id TEXT)",
    { sql: "INSERT INTO conversation_summaries VALUES (?, 1, '2026-11-02', '[]', '', '')", params: [id] },
  ])

  // when
  const result = await cas().sessions.search({ source: ["agy"], query: ["outside-only-secret"] })

  // then
  expect(result).toMatchObject({ kind: "ok", results: [] })
})

test("reading a cold WAL DB preserves every source file and creates no source shm", async () => {
  // given: the main DB alone has no step; the uncheckpointed WAL holds it.
  const path = writeAgyDb(store(), "cold-wal", [])
  const db = new Database(path)
  db.run("PRAGMA journal_mode = WAL")
  const payload = step(0, 14, field(2, "WAL-only prompt")).payload
  db.run("INSERT INTO steps VALUES (0, 14, ?)", [payload])
  rmSync(`${path}-shm`)
  const beforeNames = readdirSync(store(), { recursive: true }).map(String).sort()
  const beforeBytes = [readFileSync(path), readFileSync(`${path}-wal`)]
  try {
    // when
    const result = await cas().transcript.read({ path })

    // then
    expect(result.kind === "ok" ? result.events.map((event) => event.record) : result).toMatchObject([
      { content: "WAL-only prompt" },
    ])
    expect(readdirSync(store(), { recursive: true }).map(String).sort()).toEqual(beforeNames)
    expect([readFileSync(path), readFileSync(`${path}-wal`)]).toEqual(beforeBytes)
  } finally {
    db.close()
  }
})

test.each(["removed", "empty"])("a checkpointed WAL-mode DB is readable with %s sidecars", async (sidecars) => {
  // given
  const path = writeAgyDb(store(), "checkpointed", [step(0, 14, field(2, "checkpointed prompt"))])
  const db = new Database(path)
  db.run("PRAGMA journal_mode = WAL")
  db.close()
  if (sidecars === "empty") writeFileSync(`${path}-wal`, "")
  const files = [path, `${path}-wal`, `${path}-shm`].filter(existsSync)
  const before = files.map((file) => readFileSync(file))
  const names = readdirSync(store(), { recursive: true }).map(String).sort()

  // when
  const result = await cas().transcript.read({ path })

  // then
  expect(result.kind === "ok" ? result.events.map((event) => event.record) : result).toMatchObject([
    { content: "checkpointed prompt" },
  ])
  expect(files.map((file) => readFileSync(file))).toEqual(before)
  expect(readdirSync(store(), { recursive: true }).map(String).sort()).toEqual(names)
})
