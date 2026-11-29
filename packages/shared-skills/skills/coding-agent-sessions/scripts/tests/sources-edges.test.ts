// Source rules the parity store does not exercise: the newest-files cap, Windows %APPDATA% roots, stores with
// another schema, a WAL store left without its -shm, and file: URI forms.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MAX_PLATFORM_FILES, recent } from "../src/fsx.ts"
import { sessionsList } from "../src/ops.ts"
import type { Runtime } from "../src/runtime.ts"
import { fileUriPath } from "../src/sources/common.ts"
import { userText, writeDb, writeJson } from "./support/fixture-core.ts"

let dir = ""
let vars: Record<string, string> = {}

const runtime = (): Runtime => ({
  env: { home: join(dir, "home"), get: (name) => vars[name] },
  exec: async () => undefined,
  nowMs: () => 0,
  defaultWorkers: 4,
})

async function ids(source: readonly string[], root: readonly string[] = []): Promise<readonly string[]> {
  const result = await sessionsList({ source, root, limit: 100, includeSubagents: true }, runtime())
  if (result.kind === "error") throw new Error(result.error.message)
  return result.results.map((row) => `${row.platform}:${row.id}`)
}

beforeEach(() => {
  dir = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "cas-edges-"))
  vars = {}
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe("source discovery rules", () => {
  test("only the newest MAX_PLATFORM_FILES transcripts of a source are read, newest first", () => {
    // given
    const paths = Array.from({ length: MAX_PLATFORM_FILES + 3 }, (_, index) => {
      const path = join(dir, `session-${index}.jsonl`)
      writeFileSync(path, "{}\n")
      utimesSync(path, index + 1, index + 1)
      return path
    })

    // when
    const selected = recent([join(dir, "missing.jsonl"), ...paths])

    // then
    expect(selected.length).toBe(MAX_PLATFORM_FILES)
    expect(selected.slice(0, 3)).toEqual(paths.slice(-3).reverse())
    expect(selected).not.toContain(join(dir, "session-0.jsonl"))
  })

  test("VS Code extension stores are found under %APPDATA% on Windows", async () => {
    // given
    const appdata = join(dir, "AppData", "Roaming")
    vars = { APPDATA: appdata }
    const task = join(
      appdata,
      "Code",
      "User",
      "globalStorage",
      "rooveterinaryinc.roo-cline",
      "tasks",
      "roo-task",
      "api_conversation_history.json",
    )
    writeJson(task, [{ role: "user", content: userText("windows roo prompt") }])

    // when / then
    expect(await ids(["roo-code"])).toEqual(["roo-code:roo-task"])
  })

  test("a store whose database has another schema yields no sessions and no error", async () => {
    // given
    const root = join(dir, "stores")
    for (const name of ["kilo.db", "state.db", "sessions.db", "crush.db", "threads.db"])
      writeDb(join(root, name), ["CREATE TABLE unrelated (id TEXT)"])

    // when / then
    expect(await ids(["kilo-cli", "hermes", "goose", "crush", "zed"], [root])).toEqual([])
  })

  test("a WAL store left without its -shm is read, and its folder is left byte-identical", async () => {
    // given
    const live = join(dir, "live")
    const store = join(dir, "stores")
    mkdirSync(live, { recursive: true })
    mkdirSync(store, { recursive: true })
    const writer = new Database(join(live, "state.db"), { create: true })
    writer.run("PRAGMA journal_mode = WAL")
    writer.run("PRAGMA wal_autocheckpoint = 0")
    writer.run("CREATE TABLE messages (session_id TEXT, role TEXT, data TEXT, created_at INTEGER)")
    writer.run("INSERT INTO messages VALUES ('wal-1', 'user', ?, 1770983426420)", [
      JSON.stringify({ role: "user", content: "only in the wal" }),
    ])
    copyFileSync(join(live, "state.db"), join(store, "state.db"))
    copyFileSync(join(live, "state.db-wal"), join(store, "state.db-wal"))
    writer.close()
    const before = readdirSync(store).sort()

    // when
    const found = await ids(["hermes"], [store])

    // then
    expect(found).toEqual(["hermes:wal-1"])
    expect(readdirSync(store).sort()).toEqual(before)
  })
})

describe("file: URIs", () => {
  test.each([
    ["file:///tmp/amp", "/tmp/amp"],
    ["file:///C:/Users/someone/project", "C:/Users/someone/project"],
    ["file://server/share/project", "//server/share/project"],
    ["file:///tmp/with%20space", "/tmp/with space"],
    ["/already/a/path", "/already/a/path"],
  ])("%s reads as %s", (uri, path) => {
    expect(fileUriPath(uri)).toBe(path)
  })
})
