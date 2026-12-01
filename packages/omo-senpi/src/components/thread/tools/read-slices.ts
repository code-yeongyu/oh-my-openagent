import type { AddressEntry } from "../address-book"
import type { ThreadReadInput, ThreadToolResult } from "../contracts"
import type { SessionControl } from "../control/port"
import { isEntryCursor, staleEntryCursor } from "../paged-reader"
import { decodeTranscriptCursor, readTranscript, type ThreadTranscriptEntry } from "../reader"
import { refusal } from "../refusal-texts"
import { threadLink } from "../thread-link"
import { readItems } from "./read-item"

// A thread_read's slice: the transcript reader, the entry pages and their item ids, and `after`. It runs only inside a
// thread_read or threads.read call, so it ships in the thread client sidecar (#14951), which every call loads at its
// entry for the refusal templates; `read-ops.ts` locates the thread and hands the slice to it (`remote/lazy-ops.ts`).

/**
 * A first read takes the newest entries of the trailing window that fit the budget; a read that carries a cursor
 * pages from it (a first read's cursor names the older part of that window). Tail mode ignores the cursor, so following
 * next_cursor in tail mode returned the same slice again.
 */
function readWindow(value: ThreadReadInput): {
  mode: "tail" | "page"
  max_bytes?: number
  cursor?: string
  after?: string
} {
  return {
    mode: value.cursor === undefined ? "tail" : "page",
    max_bytes: value.max_bytes,
    cursor: value.cursor,
    after: value.after,
  }
}

const afterNotFound = (after: string, thread: string): ThreadToolResult => ({
  kind: "error",
  error: refusal("control.read_after_not_found", { after, thread }),
})

/** The refusal of arguments no leg can read with, before the thread is located. */
export function readArgumentsRefusal(value: ThreadReadInput): ThreadToolResult | undefined {
  if (value.after !== undefined && value.cursor !== undefined)
    return { kind: "error", error: refusal("control.read_after_with_cursor", {}) }
  return undefined
}

/** One bounded slice of a live thread through its control: the pages its holder serves, else its whole transcript. */
export async function readLiveSlice(control: SessionControl, value: ThreadReadInput): Promise<ThreadToolResult> {
  const paged = await pagedReadResult(control, value)
  // The whole-transcript leg (`get_messages`) names no message, so it cannot continue after one.
  if (paged === undefined && value.after !== undefined)
    return { kind: "error", error: refusal("control.read_after_unsupported", { thread: control.thread_id }) }
  return paged ?? liveReadResult(control.thread_id, control.title, await control.getMessages(), value)
}

/**
 * The slice its holder pages (#14047), or undefined when the read takes the whole transcript: the leg pages nothing,
 * the holder answers `unsupported`, or the cursor came from the whole-transcript reader. An entry cursor on a leg that
 * no longer pages is stale.
 */
async function pagedReadResult(control: SessionControl, value: ThreadReadInput): Promise<ThreadToolResult | undefined> {
  const entryCursor = value.cursor !== undefined && isEntryCursor(value.cursor)
  if (value.cursor !== undefined && !entryCursor) {
    // A file cursor cannot name a live position. Never load the entire live log to discover that.
    const cursor = decodeTranscriptCursor(value.cursor)
    return cursor?.direction === "file_scan" || cursor?.direction === "file_tail" ? staleEntryCursor() : undefined
  }
  const page = await control.readEntryPage?.({
    ...(value.max_bytes === undefined ? {} : { max_bytes: value.max_bytes }),
    ...(value.cursor === undefined ? {} : { cursor: value.cursor }),
    ...(value.after === undefined ? {} : { after: value.after }),
  })
  if (page === undefined || page.kind === "unsupported") {
    if (!entryCursor) return undefined
    return staleEntryCursor()
  }
  if (page.kind === "error") return page
  if (page.kind === "after_not_found") return afterNotFound(value.after ?? "", control.thread_id)
  return {
    kind: "ok",
    thread: control.thread_id,
    link: threadLink(control.thread_id, control.title),
    items: readItems(page.messages, page.ids),
    truncated: page.truncated,
    ...(page.next_cursor === null ? {} : { next_cursor: page.next_cursor }),
    source: "live_host",
  }
}

/**
 * A live session's whole transcript (`get_messages`) through the bounded reader; the same window rules on this device and
 * on another one. Its messages carry no entry id, so its items have none (and `after` is refused before this).
 */
export function liveReadResult(
  threadId: string,
  title: string | undefined,
  messages: readonly ThreadTranscriptEntry[],
  value: ThreadReadInput,
): ThreadToolResult {
  const live = readTranscript({ kind: "live", entries: () => messages }, { ...readWindow(value), after: undefined })
  if (live.kind === "error") return { kind: "error", error: live.error }
  if (live.kind === "after_not_found") return afterNotFound(value.after ?? "", threadId)
  return {
    kind: "ok",
    thread: threadId,
    link: threadLink(threadId, title),
    items: readItems(live.items, undefined),
    truncated: live.truncated,
    ...(live.next_cursor === null ? {} : { next_cursor: live.next_cursor }),
    source: live.source,
  }
}

/** A thread with no live owner, read from the session file its address book entry names (`read-ops.ts` readDegraded). */
export function readSessionFile(
  threadId: string,
  entry: Pick<AddressEntry, "title" | "error_note"> & { readonly session_path: string },
  value: ThreadReadInput,
): ThreadToolResult {
  const durable = readTranscript(
    { kind: "jsonl", path: entry.session_path, live_host_present: false, view: "messages" },
    readWindow(value),
  )
  if (durable.kind === "error") return { kind: "error", error: durable.error }
  if (durable.kind === "after_not_found") return afterNotFound(value.after ?? "", threadId)
  return {
    kind: "ok",
    thread: threadId,
    link: threadLink(threadId, entry.title),
    items: readItems(durable.items, durable.item_ids),
    truncated: durable.truncated,
    ...(durable.next_cursor === null ? {} : { next_cursor: durable.next_cursor }),
    source: durable.source,
    source_incomplete: durable.source_incomplete,
    ...(entry.error_note === undefined ? {} : { error_note: entry.error_note }),
  }
}
