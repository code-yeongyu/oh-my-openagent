import type { TranscriptJournal } from "@oh-my-opencode/memory-core"

/**
 * How many sessions' journals keep their parsed transcript in memory at once. A shared host restores
 * hundreds of parked sessions (code-yeongyu/senpi#8168); each journal caches every row of its session,
 * so only the most recently used ones stay resident and the rest reload from disk on their next settle.
 */
export const MAX_RESIDENT_JOURNALS = 16

export interface JournalResidency {
  journalFor(sessionId: string): TranscriptJournal
  release(sessionId: string): void
}

export function createJournalResidency(create: (sessionId: string) => TranscriptJournal): JournalResidency {
  // Map iteration follows insertion order, so re-inserting on use keeps the least recently used first.
  const resident = new Map<string, TranscriptJournal>()

  function evictBeyondLimit(): void {
    for (const [sessionId, journal] of resident) {
      if (resident.size <= MAX_RESIDENT_JOURNALS) return
      resident.delete(sessionId)
      journal.releaseCache()
    }
  }

  return {
    journalFor(sessionId) {
      const cached = resident.get(sessionId)
      if (cached !== undefined) {
        resident.delete(sessionId)
        resident.set(sessionId, cached)
        return cached
      }
      const journal = create(sessionId)
      resident.set(sessionId, journal)
      evictBeyondLimit()
      return journal
    },
    release(sessionId) {
      resident.get(sessionId)?.releaseCache()
      resident.delete(sessionId)
    },
  }
}
