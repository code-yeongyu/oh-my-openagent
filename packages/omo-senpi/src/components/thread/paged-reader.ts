/**
 * thread_read over the context tail of a session another device holds (#14047): the holder sends pages of its session
 * entries (`get_entries`), never the whole transcript, and this side projects them with the engine's own projector
 * (`remote/transcript-tail.ts`), so the messages are the ones `get_messages` answers: the current leaf's path, with its
 * compaction and branch summaries. The window rules are the live reader's (`reader.ts`): a first read takes the 60
 * newest messages and fills the byte budget from the newest one backward, so it always ends at the latest message
 * (#14173); its cursor pages the older messages of that window, each page again ending just before the oldest one the
 * previous page returned.
 *
 * A cursor names that message and the window's first one by their projected entries and binds the revision it was
 * issued at: the session's leaf, which every append, compaction and branch move changes. A changed revision is
 * `cursor_stale`, as on every other source.
 */

import { decodeEntryCursor, encodeEntryCursor } from "../../../../omo-native/bin/lib/thread-read-cursor.js"
import { threadToolFailure, type ThreadToolFailure } from "./errors"
import { readBudget, takeWithinBudget } from "./read-budget"
import { THREAD_TAIL_DEFAULT_ITEMS, type ThreadTranscriptEntry } from "./reader"

/** The newest context messages of a session (at least the window's 60 unless it has fewer), oldest first. */
export type ContextTail = {
  /** `id` names the message: its projected entry and its position among that entry's messages. */
  readonly messages: readonly { readonly id: string; readonly message: ThreadTranscriptEntry }[]
  readonly revision: string
}

export type EntryPageRead =
  | {
      readonly kind: "ok"
      readonly messages: readonly ThreadTranscriptEntry[]
      /** Each message's durable id (`<entryId>:<index>`), aligned with `messages`. */
      readonly ids: readonly string[]
      readonly truncated: boolean
      readonly next_cursor: string | null
    }
  | { readonly kind: "error"; readonly error: ThreadToolFailure }
  /** `after` named an id the tail does not hold. */
  | { readonly kind: "after_not_found" }

/** How many newest messages a tail must hold (unless the session has fewer) to answer every read. */
export const CONTEXT_TAIL_MESSAGES = THREAD_TAIL_DEFAULT_ITEMS

/** Whether the current or a previous entry reader issued this cursor. */
export function isEntryCursor(raw: string): boolean {
  return decodeEntryCursor(raw) !== null
}

/** A cursor whose position the transcript no longer has, or that a holder which pages nothing cannot answer. */
export const staleEntryCursor = (): Extract<EntryPageRead, { readonly kind: "error" }> => ({
  kind: "error",
  error: threadToolFailure(
    "cursor_stale",
    "The transcript changed after this cursor was issued, so its position no longer names the same entries.",
    "Re-read the thread without a cursor to restart from a current revision.",
  ),
})

/**
 * One bounded slice of the tail; `cursor` must be undefined or an entry cursor (`isEntryCursor`). `after` names a message
 * by its id and takes the messages newer than it, oldest first, until the budget is spent: a truncated page continues
 * with `after` set to its last id (no cursor). An id the tail does not hold is undefined (`read.after_not_found` there).
 */
export function selectEntryPage(
  tail: ContextTail,
  read: { readonly max_bytes?: number; readonly cursor?: string; readonly after?: string },
): EntryPageRead {
  const budget = readBudget(read.max_bytes)
  if (budget.kind === "error") return budget
  const { messages, revision } = tail
  if (read.after !== undefined) {
    const from = messages.findIndex((entry) => entry.id === read.after) + 1
    if (from === 0) return { kind: "after_not_found" }
    const newer = messages.slice(from)
    const { selected } = takeWithinBudget(
      newer.map((entry) => entry.message),
      budget.maxBytes,
    )
    return {
      kind: "ok",
      messages: selected,
      ids: newer.slice(0, selected.length).map((entry) => entry.id),
      truncated: selected.length < newer.length,
      next_cursor: null,
    }
  }
  let floor = Math.max(0, messages.length - CONTEXT_TAIL_MESSAGES)
  let end = messages.length
  if (read.cursor !== undefined) {
    const cursor = decodeEntryCursor(read.cursor)
    if (cursor === null || cursor === "retired" || cursor.revision !== revision) return staleEntryCursor()
    floor = messages.findIndex((entry) => entry.id === cursor.floor)
    end = messages.findIndex((entry) => entry.id === cursor.before)
    if (floor === -1 || end < floor) return staleEntryCursor()
  }
  const { selected } = takeWithinBudget(
    messages.slice(floor, end).map((entry) => entry.message),
    budget.maxBytes,
    "end",
  )
  const start = end - selected.length
  const truncated = start > floor
  const before = messages[start]?.id
  const first = messages[floor]?.id
  return {
    kind: "ok",
    messages: selected,
    ids: messages.slice(start, end).map((entry) => entry.id),
    truncated,
    next_cursor:
      truncated && before !== undefined && first !== undefined
        ? encodeEntryCursor({ revision, before, floor: first })
        : null,
  }
}
