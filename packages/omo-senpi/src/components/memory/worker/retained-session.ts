import {
  acquireLock,
  createLockRecord,
  LockContentionError,
  releaseLock,
  type LockRecord,
} from "@oh-my-opencode/memory-core"
import { isRecord } from "../wiring-context"
import type { PendingEntry } from "./retained-confirmation"

// Senpi buffers startup entries until a conversation starts. Check the same entry at
// settle without appending it again. A closed session leaves no durable acknowledgement.
export function createRetainedSession(eventCtx: unknown, current: () => boolean) {
  const manager = isRecord(eventCtx) ? eventCtx.sessionManager : undefined
  const waiting = new Map<string, PendingEntry>()
  // Other sessions must not append the same notice while this one still has it buffered.
  // Only the notice is reserved. Closing the session or losing its process frees it.
  const held = new Map<string, LockRecord>()
  let blocked = false
  let closed = false
  return {
    manager,
    waiting,
    current: () => !closed && current(),
    get pending() {
      return blocked || waiting.size > 0
    },
    async close() {
      closed = true
      const locks = [...held]
      held.clear()
      await Promise.all(locks.map(([path, record]) => releaseLock(path, record)))
    },
    async withClaim<T>(path: string, runId: string, fn: () => Promise<T>) {
      let lock = held.get(path)
      if (!lock) {
        lock = await createLockRecord("retained-notice")
        try {
          await acquireLock(path, lock)
        } catch (error) {
          if (!(error instanceof LockContentionError)) throw error
          blocked = true
          return
        }
      }
      held.delete(path)
      try {
        return await fn()
      } finally {
        if (waiting.has(runId) && !closed) held.set(path, lock)
        else await releaseLock(path, lock)
      }
    },
    retry() {
      blocked = false
    },
  }
}
