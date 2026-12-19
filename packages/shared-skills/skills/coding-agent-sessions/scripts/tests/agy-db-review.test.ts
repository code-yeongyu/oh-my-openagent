import { afterEach, beforeEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connect } from "../sdk.ts"
import { MAX_PLATFORM_FILES } from "../src/fsx.ts"
import { scanAgy } from "../src/sources/agy.ts"
import { withReadDb } from "../src/sqlite.ts"
import { field, message, step, writeAgyDb } from "./support/fixture-agy-db.ts"
import { writeAgyTranscript } from "./support/fixture-harness.ts"

let home = ""
const store = () => join(home, ".gemini", "antigravity-cli")
const env = () => ({ home, get: () => undefined })

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "cas-agy-review-"))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

test("DB discovery uses the first available step timestamp", async () => {
  // given
  writeAgyDb(store(), "later-time", [
    { index: 0, type: 14, payload: message(field(1, 14), field(19, field(2, "no timestamp"))) },
    step(1, 14, field(2, "timestamped")),
  ])

  // when
  const result = await connect({ env: env() }).sessions.list({ source: ["agy"] })

  // then
  expect(result.kind === "ok" ? result.results : result).toMatchObject([
    { id: "later-time", created_at: "2026-11-01T20:00:01.123Z" },
  ])
})

test("brain and DB discovery share one source file cap", async () => {
  // given: either collection alone fits the cap, but their union exceeds it.
  writeAgyTranscript(store(), "brain-only", ["prompt"])
  const conversations = join(store(), "conversations")
  mkdirSync(conversations, { recursive: true })
  for (let index = 0; index < MAX_PLATFORM_FILES; index++) writeFileSync(join(conversations, `db-${index}.db`), "")

  // when
  const result = await scanAgy({ env: env(), exec: async () => undefined, roots: [], workers: 1 })

  // then
  expect(result.length).toBe(MAX_PLATFORM_FILES)
})

test.each([
  { nested: "same text", expected: "ok" },
  { nested: "different text", expected: "error" },
])("direct and repeated user text must agree: $expected", async ({ nested, expected }) => {
  // given: real stores can contain the same user text in both fields.
  const path = writeAgyDb(store(), "dual", [step(0, 14, message(field(2, "same text"), field(3, field(1, nested))))])

  // when
  const result = await connect({ env: env() }).transcript.read({ path })

  // then
  expect(result.kind).toBe(expected)
  if (result.kind === "ok") expect(result.events.map((event) => event.record)).toMatchObject([{ content: "same text" }])
  else expect(result.error.code).toBe("transcript_unavailable")
})

test("a symlinked SQLite store reads its target WAL without creating sidecars beside the link", () => {
  // given
  const path = writeAgyDb(store(), "target", [])
  const writer = new Database(path)
  writer.run("PRAGMA journal_mode = WAL")
  writer.run("INSERT INTO steps VALUES (0, 14, ?)", [step(0, 14, field(2, "WAL-only")).payload])
  const link = join(home, "linked.db")
  symlinkSync(path, link)
  try {
    // when
    const result = withReadDb(link, (reader) => reader.all("SELECT idx FROM steps"))

    // then
    expect(result).toEqual([{ idx: 0 }])
    expect(existsSync(`${link}-shm`)).toBe(false)
    expect(existsSync(`${link}-wal`)).toBe(false)
  } finally {
    writer.close()
  }
})

test.each(["existing", "created"])("a private snapshot refuses a source with %s WAL changed during reading", (wal) => {
  // given
  const path = writeAgyDb(store(), "changing", [])
  const setup = new Database(path)
  setup.run("PRAGMA journal_mode = WAL")
  setup.close()
  const writer = wal === "existing" ? new Database(path) : undefined
  writer?.run("INSERT INTO steps VALUES (0, 14, ?)", [step(0, 14, field(2, "before copy")).payload])
  if (existsSync(`${path}-shm`)) rmSync(`${path}-shm`)
  try {
    // when: a source sidecar changes while the helper's private read is in progress.
    const result = withReadDb(path, (reader) => {
      const rows = reader.all("SELECT idx FROM steps")
      writeFileSync(`${path}-wal`, new Uint8Array(64))
      return rows
    })

    // then
    expect(result).toBeUndefined()
  } finally {
    writer?.close()
  }
})
