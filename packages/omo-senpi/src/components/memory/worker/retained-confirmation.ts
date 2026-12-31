import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { open, stat } from "@oh-my-opencode/memory-core/fs"

import { isRecord } from "../wiring-context"
import { REFLECTION_COMPLETION_ENTRY_TYPE, type ReflectionLiveSession } from "./completion-contracts"
import type { Notice } from "./retained-notice"
import { readRunJson, writeRunJsonAtomic } from "./run-artifacts"

export interface PendingEntry {
  readonly file: string
  readonly offset: number
  readonly id: string
  readonly delivery: Notice["delivery"]
}

function matches(entry: unknown, notice: Notice, id: string) {
  return (
    isRecord(entry) &&
    entry.type === "custom" &&
    entry.customType === REFLECTION_COMPLETION_ENTRY_TYPE &&
    isRecord(entry.data) &&
    entry.data.retainedNoticeId === id &&
    entry.data.runId === notice.runId &&
    entry.data.retainedFolder === notice.retainedFolder
  )
}

// The first turn may flush arbitrarily many buffered entries before this notice.
// Read complete JSONL records from the pre-append position and stop at our own id.
async function persisted(entry: PendingEntry, notice: Notice) {
  const file = await open(entry.file, "r").catch((error: unknown) => {
    if (isRecord(error) && error.code === "ENOENT") return undefined
    throw error
  })
  if (!file) return false
  try {
    const buffer = Buffer.alloc(64 * 1024)
    const end = (await file.stat()).size
    let position = entry.offset
    let fragments: Buffer[] = []
    while (position < end) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, end - position), position)
      if (!bytesRead) break
      position += bytesRead
      const bytes = buffer.subarray(0, bytesRead)
      let start = 0
      for (let i = bytes.indexOf(10); i !== -1; i = bytes.indexOf(10, start)) {
        const part = bytes.subarray(start, i)
        const line = fragments.length ? Buffer.concat([...fragments, part]) : part
        fragments = []
        start = i + 1
        if (!line.includes(entry.id)) continue
        try {
          if (matches(JSON.parse(line.toString()), notice, entry.id)) return true
        } catch {
          // An interrupted write cannot confirm this notice.
          continue
        }
      }
      if (start < bytes.length) fragments.push(Buffer.from(bytes.subarray(start)))
    }
    return false
  } finally {
    await file.close()
  }
}

// Save the id before asking Senpi to append. If we die before the receipt lands,
// the next session can prove the append against the original session file.
export async function confirmNotice(
  live: ReflectionLiveSession,
  notice: Notice & { readonly retainedErrors?: readonly string[] },
  folder?: string,
) {
  const session = live.retainedSession
  const manager = session?.manager
  if (!session || !session.current() || !isRecord(manager) || typeof manager.getLeafEntry !== "function") return
  const intent = folder && join(folder, "notifying.json")
  const waiting = session.waiting.get(notice.runId)
  const previous =
    waiting ??
    (intent
      ? await readRunJson<PendingEntry>(intent).catch((error: unknown) => {
          if (!isRecord(error) || error.code !== "ENOENT") throw error
          return undefined
        })
      : undefined)
  if (previous && (await persisted(previous, notice))) {
    session.waiting.delete(notice.runId)
    return previous.delivery
  }
  if (waiting) return
  const id = randomUUID()
  const file: unknown = typeof manager.getSessionFile === "function" ? manager.getSessionFile() : undefined
  const entry =
    typeof file === "string"
      ? { id, file, offset: (await stat(file).catch(() => undefined))?.size ?? 0, delivery: notice.delivery }
      : undefined
  if (entry && intent) await writeRunJsonAtomic(intent, entry)
  if (!session.current()) return
  live.api.appendEntry(REFLECTION_COMPLETION_ENTRY_TYPE, { ...notice, retainedNoticeId: id })
  if (!entry) {
    const leaf: unknown = await manager.getLeafEntry({ withoutImages: true })
    return session.current() && matches(leaf, notice, id) ? notice.delivery : undefined
  }
  session.waiting.set(notice.runId, entry)
  if (!(await persisted(entry, notice))) return
  session.waiting.delete(notice.runId)
  return notice.delivery
}
