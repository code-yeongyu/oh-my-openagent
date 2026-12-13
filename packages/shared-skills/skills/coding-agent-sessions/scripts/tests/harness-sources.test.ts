import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { existing } from "../src/fsx.ts"
import { sessionsGet, sessionsList, sessionsSearch } from "../src/ops.ts"
import type { SessionRow } from "../src/rows.ts"
import type { Runtime } from "../src/runtime.ts"
import { writeDb } from "./support/fixture-core.ts"
import { writeAgyStore, writeAgyTranscript, writeThread } from "./support/fixture-harness.ts"

let home = ""
let vars: Record<string, string> = {}

function runtime(): Runtime {
  return {
    env: { home, get: (name) => vars[name] },
    exec: async () => undefined,
    nowMs: () => Date.UTC(2026, 10, 29),
    defaultWorkers: 4,
  }
}

async function rows(
  source: string,
  extra: { includeSubagents?: boolean; root?: string[] } = {},
): Promise<readonly SessionRow[]> {
  const result = await sessionsList({ source: [source], limit: 100, ...extra }, runtime())
  if (result.kind === "error") throw new Error(result.error.message)
  return result.results
}

beforeEach(() => {
  home = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "cas-harness-"))
  vars = {}
})

afterEach(() => rmSync(home, { recursive: true, force: true }))

describe("omo-harness threads", () => {
  const state = () => join(home, ".local", "state", "omo-harness")

  test("a thread is a session with its turn prompts, harness/surface label, summed usage and a link to the native session", async () => {
    // given
    writeThread(state(), {
      thread: "th-parent",
      harness: "claude",
      surface: "sdk",
      turns: [
        { message: "build the parser", usage: { input_tokens: 10, output_tokens: 4 }, cost: 0.5 },
        { message: "fix the failing test", usage: { input_tokens: 6, output_tokens: 2 }, cost: 0.25 },
      ],
      native: { id: "claude-native-1", file: "/tmp/native.jsonl" },
    })

    // when
    const [row] = await rows("omo-harness")

    // then
    expect(row).toMatchObject({
      platform: "omo-harness",
      id: "th-parent",
      cwd: "/tmp/harness-work",
      model: "synthetic-model",
      agent: "claude/sdk",
      first_user_message: "build the parser",
      last_user_message: "fix the failing test",
      usage: { turn_count: 2, input_tokens: 16, output_tokens: 6, cost_total: 0.75 },
      links: [{ platform: "claude", id: "claude-native-1", path: "/tmp/native.jsonl" }],
    })
  })

  test("a child thread hangs under its parent: hidden from the default list, counted, and returned by get", async () => {
    // given
    writeThread(state(), { thread: "th-parent", harness: "codex", turns: [{ message: "plan it" }] })
    writeThread(state(), {
      thread: "th-child",
      harness: "agy",
      parent: "th-parent",
      turns: [{ message: "draw the page" }],
    })

    // when
    const mains = await rows("omo-harness")
    const detail = await sessionsGet({ source: ["harness"], session: ["th-parent"] }, runtime())

    // then
    expect(mains.map((row) => [row.id, row.subagent_count])).toEqual([["th-parent", 1]])
    expect(detail.kind === "ok" ? detail.results[0]?.subagents.map((child) => child.id) : []).toEqual(["th-child"])
  })

  test("a thread with no turns yet is still listed, with empty prompts and no link", async () => {
    // given
    writeThread(state(), { thread: "th-idle", harness: "omp", turns: [] })

    // when
    const [row] = await rows("omo-harness")

    // then
    expect(row).toMatchObject({ id: "th-idle", first_user_message: "", usage: { turn_count: 0 } })
    expect(row?.links).toBeUndefined()
  })

  test("OMO_HARNESS_STATE and an extra root are both read", async () => {
    // given
    const custom = join(home, "custom-state")
    const extra = join(home, "exported")
    writeThread(custom, { thread: "th-env", harness: "agy", turns: [{ message: "from env" }] })
    writeThread(extra, { thread: "th-root", harness: "agy", turns: [{ message: "from root" }] })
    vars = { OMO_HARNESS_STATE: custom }

    // when
    const found = await rows("omo-harness", { root: [extra] })

    // then
    expect(found.map((row) => row.id).sort()).toEqual(["th-env", "th-root"])
  })

  test("a thread in the old omo-harness folder alone is still found through the fap-drivers alias", async () => {
    // given
    writeThread(state(), { thread: "th-old", harness: "codex", turns: [{ message: "old layout" }] })

    // when
    const found = await rows("fap-drivers")

    // then
    expect(found.map((row) => [row.platform, row.id])).toEqual([["omo-harness", "th-old"]])
  })

  test("the fap-drivers folder with the old path a symlink to it is scanned once and lists each thread once", async () => {
    // given
    const renamed = join(home, ".local", "state", "fap-drivers")
    writeThread(renamed, { thread: "th-new", harness: "claude", turns: [{ message: "new layout" }] })
    symlinkSync(renamed, state())

    // when
    const found = await rows("omo-harness")

    // then
    expect(existing([renamed, state()])).toEqual([renamed])
    expect(found.map((row) => row.id)).toEqual(["th-new"])
  })

  test("FAP_DRIVERS_STATE is read, and with both variables set both folders are read", async () => {
    // given
    const fap = join(home, "fap-state")
    const legacy = join(home, "legacy-state")
    writeThread(fap, { thread: "th-fap", harness: "agy", turns: [{ message: "fap" }] })
    writeThread(legacy, { thread: "th-legacy", harness: "agy", turns: [{ message: "legacy" }] })

    // when
    vars = { FAP_DRIVERS_STATE: fap }
    const fapOnly = await rows("omo-harness")
    vars = { FAP_DRIVERS_STATE: fap, OMO_HARNESS_STATE: legacy }
    const both = await rows("omo-harness")

    // then
    expect(fapOnly.map((row) => row.id)).toEqual(["th-fap"])
    expect(both.map((row) => row.id).sort()).toEqual(["th-fap", "th-legacy"])
  })

  test("a machine without a harness state dir has no harness sessions", async () => {
    expect(await rows("omo-harness")).toEqual([])
  })
})

describe("agy conversations", () => {
  const store = () => join(home, ".gemini", "antigravity-cli")

  test("a catalogued conversation takes its prompts from the transcript and its cwd from the workspace URI", async () => {
    // given
    writeAgyStore(store(), [
      { id: "conv-1", prompts: ["style the header", "make it darker"], workspace: "file:///tmp/agy-site" },
    ])

    // when
    const [row] = await rows("agy")

    // then
    expect(row).toMatchObject({
      platform: "agy",
      id: "conv-1",
      cwd: "/tmp/agy-site",
      provider: "google",
      first_user_message: "style the header",
      last_user_message: "make it darker",
      usage: { step_count: 4 },
      created_at: "2026-11-02T09:00:00Z",
      updated_at: "2026-11-02 10:00:00.000000000+00:00",
    })
  })

  test("a child conversation is linked through conversation_parents and found by searching a later prompt", async () => {
    // given
    writeAgyStore(
      store(),
      [
        { id: "conv-main", prompts: ["build the landing page"] },
        { id: "conv-sub", prompts: ["first draft", "needle-agy-middle", "last pass"], agent: "designer" },
      ],
      [["conv-sub", "conv-main"]],
    )

    // when
    const all = await rows("agy", { includeSubagents: true })
    const found = await sessionsSearch(
      { source: ["agy"], query: ["needle-agy-middle"], includeSubagents: true },
      runtime(),
    )

    // then
    expect(all.find((row) => row.id === "conv-sub")).toMatchObject({ parent_id: "conv-main", agent: "designer" })
    expect(found.kind === "ok" ? found.results.map((row) => [row.id, row.match_reasons[0]?.field]) : []).toEqual([
      ["conv-sub", "user_message"],
    ])
  })

  test("a conversation that only has a brain transcript is listed; a catalog without the expected tables is not an error", async () => {
    // given
    writeDb(join(store(), "conversation_summaries.db"), ["CREATE TABLE unrelated (id TEXT)"])
    writeAgyTranscript(store(), "conv-brain-only", ["orphan prompt"])

    // when
    const found = await rows("agy")

    // then
    expect(found.map((row) => [row.id, row.first_user_message])).toEqual([["conv-brain-only", "orphan prompt"]])
  })

  test("scanning reads the store without writing to it", async () => {
    // given
    writeAgyStore(store(), [{ id: "conv-1", prompts: ["hello"] }])
    const before = readdirSync(store(), { recursive: true }).map(String).sort()

    // when
    await rows("agy")

    // then
    expect(readdirSync(store(), { recursive: true }).map(String).sort()).toEqual(before)
  })
})
