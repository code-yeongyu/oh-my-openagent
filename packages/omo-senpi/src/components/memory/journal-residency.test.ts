import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rmSyncEfaultTolerant } from "./teardown.test-support"

import { buildIdentityPaths, TranscriptJournal, type MemoryIdentityPaths } from "@oh-my-opencode/memory-core"

import { MAX_RESIDENT_JOURNALS } from "./journal-residency"
import { createMemoryJournalWiring } from "./journal-wiring"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0))
    rmSyncEfaultTolerant(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

class TrackedJournal extends TranscriptJournal {
  released = false

  override releaseCache(): void {
    this.released = true
    super.releaseCache()
  }
}

function fixture(): { readonly paths: MemoryIdentityPaths; readonly created: TrackedJournal[] } {
  const root = mkdtempSync(join(tmpdir(), "omo-memory-journal-residency-"))
  roots.push(root)
  return { paths: buildIdentityPaths(root, "agent-test"), created: [] }
}

function wiringFor(f: ReturnType<typeof fixture>) {
  return createMemoryJournalWiring({
    identityPaths: f.paths,
    createJournal: (journalDir) => {
      const journal = new TrackedJournal({ journalDir })
      f.created.push(journal)
      return journal
    },
  })
}

function turns(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    kind: "user" as const,
    messageId: `m${index}`,
    text: `turn ${index}`,
  }))
}

describe("journal residency (code-yeongyu/senpi#8168)", () => {
  test("#given a host that settles more sessions than the residency bound #when every session has gone idle #then only the most recently used journals keep their rows in memory", async () => {
    // given
    const f = fixture()
    const wiring = wiringFor(f)
    const sessions = MAX_RESIDENT_JOURNALS * 4

    // when
    for (let index = 0; index < sessions; index += 1) await wiring.journalFor(`session-${index}`).reconcile(turns(8))

    // then
    const resident = f.created.filter((journal) => !journal.released)
    expect(f.created).toHaveLength(sessions)
    expect(resident).toHaveLength(MAX_RESIDENT_JOURNALS)
    expect(resident).toEqual(f.created.slice(-MAX_RESIDENT_JOURNALS))
  })

  test("#given a session evicted from residency #when it settles again #then it reloads its journal from disk without duplicating rows", async () => {
    // given
    const f = fixture()
    const wiring = wiringFor(f)
    for (let index = 0; index <= MAX_RESIDENT_JOURNALS; index += 1)
      await wiring.journalFor(`session-${index}`).reconcile(turns(8))
    expect(f.created[0]?.released).toBe(true)

    // when
    const result = await wiring.journalFor("session-0").reconcile(turns(9))

    // then
    expect(result).toEqual({ appended: 1, skipped: 8 })
    expect(await wiring.journalFor("session-0").readEntries()).toHaveLength(9)
  })

  test("#given a resident session #when the session closes #then its cached rows are released and its journal on disk is kept", async () => {
    // given
    const f = fixture()
    const wiring = wiringFor(f)
    const journal = wiring.journalFor("session-alpha")
    await journal.reconcile(turns(5))

    // when
    wiring.release("session-alpha")

    // then
    expect(f.created[0]?.released).toBe(true)
    const reopened = wiring.journalFor("session-alpha")
    expect(reopened).not.toBe(journal)
    expect(await reopened.readEntries()).toHaveLength(5)
  })
})
