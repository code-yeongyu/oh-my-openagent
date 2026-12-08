import type { TranscriptJournal } from "@oh-my-opencode/memory-core"

/**
 * How long a session's journal keeps its parsed transcript in memory after its last settle. Each journal caches
 * every row of its session, and a shared host restores hundreds of parked sessions (code-yeongyu/senpi#8168), so
 * a journal idle this long drops its rows and reloads them from disk on its next settle. Sessions settling in the
 * same mass wake stay well inside the window and keep answering from the cache (omo#14351).
 */
export const JOURNAL_IDLE_EVICTION_MS = 10 * 60 * 1000

export interface JournalResidency {
  journalFor(sessionId: string): TranscriptJournal
  release(sessionId: string): void
}

interface Resident {
  readonly journal: TranscriptJournal
  readonly lastUsedAt: number
}

export function createJournalResidency(
  create: (sessionId: string) => TranscriptJournal,
  now: () => number,
): JournalResidency {
  // Map iteration follows insertion order and every use re-inserts, so the least recently used come first.
  const resident = new Map<string, Resident>()

  function evictIdle(at: number): void {
    for (const [sessionId, entry] of resident) {
      if (at - entry.lastUsedAt < JOURNAL_IDLE_EVICTION_MS) return
      resident.delete(sessionId)
      entry.journal.releaseCache()
    }
  }

  return {
    journalFor(sessionId) {
      const at = now()
      const cached = resident.get(sessionId)
      resident.delete(sessionId)
      evictIdle(at)
      const journal = cached?.journal ?? create(sessionId)
      resident.set(sessionId, { journal, lastUsedAt: at })
      return journal
    },
    release(sessionId) {
      resident.get(sessionId)?.journal.releaseCache()
      resident.delete(sessionId)
    },
  }
}
