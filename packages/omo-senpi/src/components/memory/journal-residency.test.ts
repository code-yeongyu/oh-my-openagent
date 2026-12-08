import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rmSyncEfaultTolerant } from "./teardown.test-support"

import { buildIdentityPaths, TranscriptJournal, type MemoryIdentityPaths } from "@oh-my-opencode/memory-core"

import { JOURNAL_IDLE_EVICTION_MS } from "./journal-residency"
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

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "omo-memory-journal-residency-"))
  roots.push(root)
  const clock = { at: 1_000_000 }
  const created = new Map<string, TrackedJournal[]>()
  const paths: MemoryIdentityPaths = buildIdentityPaths(root, "agent-test")
  const wiring = createMemoryJournalWiring({
    identityPaths: paths,
    now: () => clock.at,
    createJournal: (journalDir) => {
      const journal = new TrackedJournal({ journalDir })
      const sessionId = journalDir.slice(journalDir.lastIndexOf("/") + 1)
      created.set(sessionId, [...(created.get(sessionId) ?? []), journal])
      return journal
    },
  })
  return { wiring, clock, created }
}

function turns(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    kind: "user" as const,
    messageId: `m${index}`,
    text: `turn ${index}`,
  }))
}

describe("journal residency (code-yeongyu/senpi#8168)", () => {
  test("#given many restored sessions that settled once and went idle #when a live session settles after the idle window #then every idle journal drops its rows and the live one keeps its own", async () => {
    // given
    const f = fixture()
    for (let index = 0; index < 50; index += 1) await f.wiring.journalFor(`parked-${index}`).reconcile(turns(8))

    // when
    f.clock.at += JOURNAL_IDLE_EVICTION_MS
    await f.wiring.journalFor("live").reconcile(turns(3))

    // then
    const parked = [...f.created.entries()].filter(([id]) => id.startsWith("parked-")).flatMap(([, list]) => list)
    expect(parked).toHaveLength(50)
    expect(parked.every((journal) => journal.released)).toBe(true)
    expect(f.created.get("live")?.[0]?.released).toBe(false)
  })

  test("#given sessions settling again inside the idle window #when another session settles #then none of them is evicted", async () => {
    // given
    const f = fixture()
    for (let index = 0; index < 50; index += 1) await f.wiring.journalFor(`storm-${index}`).reconcile(turns(8))

    // when
    f.clock.at += JOURNAL_IDLE_EVICTION_MS - 1
    await f.wiring.journalFor("probe").reconcile(turns(1))

    // then
    expect([...f.created.values()].flat().some((journal) => journal.released)).toBe(false)
  })

  test("#given a session evicted for idleness #when it settles again #then it reloads its journal from disk without duplicating rows", async () => {
    // given
    const f = fixture()
    await f.wiring.journalFor("session-0").reconcile(turns(8))
    f.clock.at += JOURNAL_IDLE_EVICTION_MS
    await f.wiring.journalFor("other").reconcile(turns(1))
    expect(f.created.get("session-0")?.[0]?.released).toBe(true)

    // when
    const result = await f.wiring.journalFor("session-0").reconcile(turns(9))

    // then
    expect(result).toEqual({ appended: 1, skipped: 8 })
    expect(await f.wiring.journalFor("session-0").readEntries()).toHaveLength(9)
  })

  test("#given a resident session #when the session closes #then its cached rows are released and its journal on disk is kept", async () => {
    // given
    const f = fixture()
    const journal = f.wiring.journalFor("session-alpha")
    await journal.reconcile(turns(5))

    // when
    f.wiring.release("session-alpha")

    // then
    expect(f.created.get("session-alpha")?.[0]?.released).toBe(true)
    const reopened = f.wiring.journalFor("session-alpha")
    expect(reopened).not.toBe(journal)
    expect(await reopened.readEntries()).toHaveLength(5)
  })
})
