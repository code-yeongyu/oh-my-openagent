import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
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
