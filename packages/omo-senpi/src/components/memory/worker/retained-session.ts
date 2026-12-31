import {
  acquireLock,
  createLockRecord,
  LockContentionError,
  releaseLock,
  type LockRecord,
} from "@oh-my-opencode/memory-core"
import { open, stat } from "@oh-my-opencode/memory-core/fs"
import { isRecord } from "../wiring-context"
import {
  REFLECTION_COMPLETION_ENTRY_TYPE,
  type ReflectionCompletionApi,
  type ReflectionCompletionRecord,
} from "./completion-contracts"

type Notice = Pick<ReflectionCompletionRecord, "runId" | "retainedFolder">
interface PendingEntry {
  readonly file: string
  readonly offset: number
  readonly id: string
}

function matches(entry: unknown, notice: Notice) {
  return (
    isRecord(entry) &&
    entry.type === "custom" &&
    entry.customType === REFLECTION_COMPLETION_ENTRY_TYPE &&
    isRecord(entry.data) &&
    entry.data.runId === notice.runId &&
    entry.data.retainedFolder === notice.retainedFolder
  )
}

// Only look near the append, even if the first turn after startup was very long.
async function persisted(entry: PendingEntry, notice: Notice) {
  const file = await open(entry.file, "r").catch((error: unknown) => {
    if (isRecord(error) && error.code === "ENOENT") return undefined
    throw error
  })
  if (!file) return false
  try {
    const buffer = Buffer.alloc(128 * 1024)
    const { bytesRead } = await file.read(buffer, 0, buffer.length, entry.offset)
    const lines = buffer.toString("utf8", 0, bytesRead).split("\n")
    lines.pop()
    return lines.some((line) => {
      if (!line.includes(entry.id)) return false
      try {
        const value: unknown = JSON.parse(line)
        return isRecord(value) && value.id === entry.id && matches(value, notice)
      } catch {
        return false
      }
    })
  } finally {
    await file.close()
  }
}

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
    async confirm(api: ReflectionCompletionApi, notice: Notice) {
      if (!isRecord(manager) || typeof manager.getLeafEntry !== "function" || !current()) return false
      let entry = waiting.get(notice.runId)
      if (!entry) {
        const file: unknown = typeof manager.getSessionFile === "function" ? manager.getSessionFile() : undefined
        const offset = typeof file === "string" ? ((await stat(file).catch(() => undefined))?.size ?? 0) : 0
        if (!current()) return false
        api.appendEntry(REFLECTION_COMPLETION_ENTRY_TYPE, notice)
        const leaf: unknown = await manager.getLeafEntry({ withoutImages: true })
        if (!current() || !matches(leaf, notice)) return false
        if (typeof file !== "string") return true
        if (!isRecord(leaf) || typeof leaf.id !== "string") return false
        entry = { file, offset, id: leaf.id }
        waiting.set(notice.runId, entry)
      }
      if (!(await persisted(entry, notice)) || !current()) return false
      waiting.delete(notice.runId)
      return true
    },
  }
}
