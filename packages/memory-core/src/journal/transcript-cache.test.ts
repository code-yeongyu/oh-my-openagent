import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test"
import { appendFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as resilient from "../fs/resilient"
import { landsIn } from "../fs/spy-scope.test-support"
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

describe("TranscriptJournal snapshot reads (#11950)", () => {
  test("#given a snapshot already read #when rows are appended and it is read again #then only the appended rows are parsed and the full file is not reread", async () => {
    // given
    const { store, transcriptReads } = journal()
    await store.reconcile(userTurns(12))
    const first = await store.readEntriesSnapshot()
    const readsBefore = transcriptReads()

    // when
    await store.reconcile(userTurns(13))
    const second = await store.readEntriesSnapshot()

    // then
    expect(transcriptReads()).toBe(readsBefore)
    expect(second).toHaveLength(13)
    expect(second.slice(0, 12)).toEqual(first)
    expect(second).toEqual(await store.readEntries())
  })

  test("#given a torn trailing line #when the snapshot is read before and after the append completes #then the partial row is skipped once and counted once", async () => {
    // given
    const { store, transcriptReads } = journal()
    await store.reconcile(userTurns(12))
    await store.readEntriesSnapshot()
    const row = JSON.stringify({
      kind: "user",
      captured_at: "2026-12-14T00:00:00.000Z",
      source_line_id: "torn:0",
      source_message_id: "torn",
      text: "torn turn",
    })
    const cut = Math.floor(row.length / 2)

    // when
    appendFileSync(store.transcriptPath, row.slice(0, cut))
    const torn = await store.readEntriesSnapshot()
    appendFileSync(store.transcriptPath, `${row.slice(cut)}\n`)
    const completed = await store.readEntriesSnapshot()

    // then
    expect(torn).toHaveLength(12)
    expect(completed).toHaveLength(13)
    expect(completed.filter((entry) => entry.source_line_id === "torn:0")).toHaveLength(1)
    expect(transcriptReads()).toBe(1)
  })
})
