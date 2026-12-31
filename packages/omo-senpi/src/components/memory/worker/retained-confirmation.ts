import { randomUUID } from "node:crypto"
import { open, stat } from "@oh-my-opencode/memory-core/fs"

import { isRecord } from "../wiring-context"
import { REFLECTION_COMPLETION_ENTRY_TYPE, type ReflectionLiveSession } from "./completion-contracts"
import type { Notice } from "./retained-notice"
import { noticeError } from "./retained-snapshot"
import type { NoticeState } from "./retained-state"

export interface PendingEntry {
  readonly file: string
  readonly offset: number
  readonly id: string
  readonly delivery: Notice["delivery"]
  readonly version: string
}

function matches(entry: unknown, notice: Notice, id: string, version: string) {
  return (
    isRecord(entry) &&
    entry.type === "custom" &&
    entry.customType === REFLECTION_COMPLETION_ENTRY_TYPE &&
    isRecord(entry.data) &&
    entry.data.retainedNoticeId === id &&
    entry.data.retainedVersion === version &&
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
          if (matches(JSON.parse(line.toString()), notice, entry.id, entry.version)) return true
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

function isIntent(value: unknown): value is PendingEntry {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.version === "string" &&
    typeof value.file === "string" &&
    typeof value.offset === "number" &&
    Number.isSafeInteger(value.offset) &&
    value.offset >= 0 &&
    isRecord(value.delivery) &&
    value.delivery.status === "consumed"
  )
}

// An unreadable previous transcript is not proof. Include the reason on the
// replacement entry and confirm that entry independently of the damaged one.
async function previousDelivery(state: NoticeState, notice: Notice) {
  const entry = await state.read("notifying.json", isIntent)
  if (entry?.version !== state.version || state.errors.length) return
  try {
    if (await persisted(entry, notice)) return entry.delivery
    state.errors.push(entry.file + " (previous notice not found)")
  } catch (error) {
    state.errors.push(noticeError(entry.file, error))
  }
}

export async function confirmNotice(
  live: ReflectionLiveSession,
  notice: Notice & { readonly retainedWarning?: string },
  state?: NoticeState,
) {
  const session = live.retainedSession
  const manager = session?.manager
  if (!session || !session.current() || !isRecord(manager) || typeof manager.getLeafEntry !== "function") return
  const version = state?.version ?? ""
  const waiting = session.waiting.get(notice.runId)
  if (waiting) {
    if (waiting.version === version) {
      if (!(await persisted(waiting, notice))) return
      session.waiting.delete(notice.runId)
      return waiting.delivery
    }
    session.waiting.delete(notice.runId)
  }
  if (state) {
    const proof = await previousDelivery(state, notice)
    if (proof) return proof
  }
  const id = randomUUID()
  const file: unknown = typeof manager.getSessionFile === "function" ? manager.getSessionFile() : undefined
  const entry =
    typeof file === "string"
      ? { id, file, version, offset: (await stat(file).catch(() => undefined))?.size ?? 0, delivery: notice.delivery }
      : undefined
  if (entry && state) await state.write("notifying.json", entry)
  if (!session.current()) return
  try {
    live.api.appendEntry(REFLECTION_COMPLETION_ENTRY_TYPE, {
      ...notice,
      retainedNoticeId: id,
      retainedVersion: version,
      ...(state?.errors.length ? { retainedErrors: [...new Set(state.errors)] } : {}),
    })
  } catch (error) {
    // Trying to append a warning to the failed session would repeat the same failure.
    live.logger?.warn("Could not append memory notice", { runId: notice.runId, error: String(error) })
    return
  }
  if (!entry) {
    const leaf: unknown = await manager.getLeafEntry({ withoutImages: true })
    return session.current() && matches(leaf, notice, id, version) ? notice.delivery : undefined
  }
  session.waiting.set(notice.runId, entry)
  if (!(await persisted(entry, notice))) return
  session.waiting.delete(notice.runId)
  return notice.delivery
}
