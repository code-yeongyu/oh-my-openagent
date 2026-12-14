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
import { THREAD_READ_DEFAULT_BYTES } from "./contracts"
import { threadToolFailure, type ThreadToolFailure } from "./errors"
import { takeWithinBudget } from "./read-budget"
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
      readonly truncated: boolean
      readonly next_cursor: string | null
    }
  | { readonly kind: "error"; readonly error: ThreadToolFailure }

/** How many newest messages a tail must hold (unless the session has fewer) to answer a read with no `limit`. */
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

export type EntryRead = { readonly max_bytes?: number; readonly cursor?: string; readonly window?: number }

/** The window a read pages: a first read's `limit`, else the one its cursor carries (undefined: the default 60). */
export function entryReadWindow(read: EntryRead): number | undefined {
  if (read.window !== undefined) return read.window
  const cursor = read.cursor === undefined ? null : decodeEntryCursor(read.cursor)
  return cursor === null || cursor === "retired" ? undefined : cursor.window
}

/** One bounded slice of the tail; `cursor` must be undefined or an entry cursor (`isEntryCursor`). */
export function selectEntryPage(tail: ContextTail, read: EntryRead): EntryPageRead {
  const { messages, revision } = tail
  const window = entryReadWindow(read)
  let floor = Math.max(0, messages.length - (window ?? CONTEXT_TAIL_MESSAGES))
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
    read.max_bytes ?? THREAD_READ_DEFAULT_BYTES,
    "end",
  )
  const start = end - selected.length
  const truncated = start > floor
  const before = messages[start]?.id
  const first = messages[floor]?.id
  return {
    kind: "ok",
    messages: selected,
    truncated,
    next_cursor:
      truncated && before !== undefined && first !== undefined
        ? encodeEntryCursor({ revision, before, floor: first, ...(window === undefined ? {} : { window }) })
        : null,
  }
}
