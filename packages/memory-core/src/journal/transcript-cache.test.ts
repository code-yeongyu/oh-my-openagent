import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as resilient from "../fs/resilient"
import { landsIn } from "../fs/spy-scope.test-support"
import { projectTranscriptEntries, transcriptOriginOf } from "./entries"
import { TranscriptJournal } from "./store"

const roots: string[] = []
let readSpy: Mock<typeof resilient.readFile>
beforeEach(() => {
  readSpy = spyOn(resilient, "readFile")
})
afterEach(() => {
  readSpy.mockRestore()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function journal(): { readonly store: TranscriptJournal; readonly transcriptReads: () => number } {
  const root = mkdtempSync(join(tmpdir(), "omo-transcript-cache-"))
  roots.push(root)
  const store = new TranscriptJournal({ journalDir: join(root, "conversation-a") })
  return {
    store,
    transcriptReads: () =>
      readSpy.mock.calls.filter(([path]) => landsIn(root, path) && path === store.transcriptPath).length,
  }
}

function userTurns(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    kind: "user" as const,
    messageId: `m${index}`,
    text: `turn ${index}`,
  }))
}

describe("TranscriptJournal cache residency (code-yeongyu/senpi#8168)", () => {
  test("legacy rows stay unchanged on reconcile while new user rows always record an origin", async () => {
    // given
    const { store } = journal()
    await resilient.mkdir(store.options.journalDir)
    const legacy =
      '{"kind":"user","text":"old","captured_at":"2026-01-01T00:00:00Z","source_line_id":"m0:user","source_message_id":"m0"}\n'
    await resilient.writeFile(store.transcriptPath, legacy)

    // when
    const result = await store.reconcile([{ kind: "user", messageId: "m0", text: "old", origin: "person" }])
    const old = await store.readEntries()
    const unchanged = await resilient.readFile(store.transcriptPath, "utf8")
    const projected = projectTranscriptEntries({ kind: "user", messageId: "m1", text: "new" }, "t")
    await store.append([{ ...JSON.parse(legacy), source_line_id: "m2:user", source_message_id: "m2" }])

    // then
    expect(result).toEqual({ appended: 0, skipped: 1 })
    expect(unchanged).toBe(legacy)
    expect(old.map(transcriptOriginOf)).toEqual(["unknown"])
    expect(old[0]).not.toHaveProperty("origin")
    expect(old[0]).not.toHaveProperty("sent_at")
    expect(projected[0]).toMatchObject({ origin: "unknown" })
    expect((await store.readEntriesSnapshot())[1]).toMatchObject({ origin: "unknown" })
  })

  test("one legacy correction replaces expanded text in every read without adding trust or moving the cursor", async () => {
    // given
    const { store } = journal()
    await resilient.mkdir(store.options.journalDir)
    const legacy =
      '{"kind":"user","text":"expanded","captured_at":"2026-01-01T00:00:00Z","source_line_id":"m0:user","source_message_id":"m0"}\n'
    await resilient.writeFile(store.transcriptPath, legacy)
    await store.reconcile([
      { kind: "user", messageId: "m0", text: "unproven" },
      { kind: "assistant", messageId: "m1", textBlocks: ["done"] },
    ])
    const before = await resilient.readFile(store.transcriptPath, "utf8")
    const typed = [{ kind: "user", messageId: "m0", text: "/review", origin: "person" }] as const

    // when
    const first = await store.reconcile(typed)
    const cached = await store.readEntries()
    store.releaseCache()
    const next = await store.reconcile(typed)

    // then
    expect(first).toEqual({ appended: 1, skipped: 0 })
    expect(next).toEqual({ appended: 0, skipped: 1 })
    const disk = await resilient.readFile(store.transcriptPath, "utf8")
    expect(before.startsWith(legacy)).toBe(true)
    expect(disk.startsWith(before)).toBe(true)
    expect(disk.trim().split("\n")).toHaveLength(3)
    for (const rows of [
      cached,
      await store.readEntries(),
      await store.readEntriesSnapshot(),
      (await store.captureReflectionSnapshot())?.entries,
    ]) {
      expect(rows).toHaveLength(2)
      expect(rows?.[0]).toMatchObject({ source_message_id: "m0", text: "/review", origin: "unknown" })
      expect(rows?.[1]).toMatchObject({ source_message_id: "m1" })
    }
  })

  test("bad attribution preserves text without trusting the sender on locked and dream reads", async () => {
    // given
    const { store } = journal()
    await resilient.mkdir(store.options.journalDir)
    const rows = [
      { origin: "human", sender: { id: "external" }, sent_at: "2026-01-03T01:00:00+01:00" },
      { origin: "person", sender: { id: "" } },
      { origin: "person", sender: { id: "external", label: 1 } },
      { origin: "person", sender: null },
      { kind: "assistant", origin: "person", sender: { id: "external" }, sent_at: "2026-01-03T01:00:00Z" },
      { origin: "agent", sent_at: 123 },
      { sent_at: "2026-02-30T00:00:00Z" },
      { origin: "agent", sender: { id: "" } },
    ].map((fields, i) => ({
      kind: "user",
      text: String(i),
      captured_at: "t",
      source_line_id: String(i),
      source_message_id: String(i),
      ...fields,
    }))
    await resilient.writeFile(store.transcriptPath, rows.map((row) => JSON.stringify(row)).join("\n"))

    // when
    const locked = await store.readEntries()
    const dream = await store.readEntriesSnapshot()

    // then
    for (const entries of [locked, dream]) {
      expect(entries.map((row) => (row.kind === "user" ? [row.text, row.origin] : row.kind))).toEqual([
        ["0", "unknown"],
        ["1", "unknown"],
        ["2", "unknown"],
        ["3", "unknown"],
        "assistant",
        ["5", "agent"],
        ["6", undefined],
        ["7", "agent"],
      ])
      expect(entries[0]).toMatchObject({ sent_at: "2026-01-03T01:00:00+01:00" })
      expect(entries[4]).not.toHaveProperty("sent_at")
      expect(entries[5]).not.toHaveProperty("sent_at")
      expect(entries[6]).not.toHaveProperty("sent_at")
      expect(entries[6]).not.toHaveProperty("origin")
      for (const row of entries) expect(row).not.toHaveProperty("sender")
      expect(entries[4]).not.toHaveProperty("origin")
    }
  })

  test("stored automation markers lower even legacy rows without rewriting the journal", async () => {
    // given
    const { store } = journal()
    await resilient.mkdir(store.options.journalDir)
    const raw = ["<hc from=worker>ok", "<hc>ok", "[Scheduled prompt 1] ok"]
      .map((text, index) =>
        JSON.stringify({
          kind: "user",
          text,
          captured_at: "t",
          source_line_id: String(index),
          source_message_id: String(index),
          ...(index === 0 ? {} : { origin: "person" }),
        }),
      )
      .join("\n")
    await resilient.writeFile(store.transcriptPath, raw)

    // when
    const locked = await store.readEntries()
    const dream = await store.readEntriesSnapshot()

    // then
    for (const rows of [locked, dream]) {
      expect(rows.map((row) => row.kind === "user" && row.origin)).toEqual(["agent", "agent", "agent"])
    }
    expect(await resilient.readFile(store.transcriptPath, "utf8")).toBe(raw)
  })

  test("#given a journal whose rows are cached #when a settle reconciles without releasing #then the transcript is not read again", async () => {
    // given
    const { store, transcriptReads } = journal()
    await store.reconcile(userTurns(12))
    const readsBefore = transcriptReads()

    // when
    const result = await store.reconcile(userTurns(12))

    // then
    expect(result).toEqual({ appended: 0, skipped: 12 })
    expect(transcriptReads()).toBe(readsBefore)
  })

  test("#given a journal whose cache was released #when the next settle reconciles #then it reloads every row from disk once and still deduplicates", async () => {
    // given
    const { store, transcriptReads } = journal()
    await store.reconcile(userTurns(12))
    const rows = await store.readEntries()
    const readsBefore = transcriptReads()

    // when
    store.releaseCache()
    const result = await store.reconcile(userTurns(13))

    // then
    expect(transcriptReads()).toBe(readsBefore + 1)
    expect(result).toEqual({ appended: 1, skipped: 12 })
    expect((await store.readEntries()).slice(0, 12)).toEqual(rows)
  })
})
