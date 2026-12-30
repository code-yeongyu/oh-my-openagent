import type { ThreadFileReadReason, ThreadReadInput, ThreadState, ThreadToolResult } from "../contracts"
import type { listCandidates } from "../remote/lazy-ops"
import { largeTranscript, transcriptTooLarge } from "../local-read-failure"
import { isEntryCursor, staleEntryCursor } from "../paged-reader"
import { decodeTranscriptCursor, readTranscript, type ThreadTranscriptEntry } from "../reader"
import { threadLink } from "../thread-link"
import { degradedSummary, failure, rowNamed, sendAddressBook, summary } from "./internals"
import { readItem } from "./read-item"
import { readWindow } from "./read-window"
import { threadRow } from "./thread-row"
import { listedStates } from "./thread-state"
import { countHostAnswers } from "../remote/listing-liveness"
import type { ThreadHostSession, ThreadHostView, ThreadToolSurfaceOptions } from "./ports"
/**
 * `thread_list` over one host view. Default scope is the caller's workspace, the same test
 * thread_send applies before it delivers; the address book itself spans every workspace the host
 * knows. A session no engine holds is still a thread, listed `inactive` from its JSONL: one whose
 * endpoint stopped answering (with the endpoint's failure in error_note), and one whose session file
 * is in the scanned session directories (the caller's workspace, every workspace with `all_scope`;
 * the newest files only) after its engine closed it. `inactive_dropped` counts the threads of the files that listing did not
 * read, each inactive or archived (with `inactive_truncated`), when the filter shows either: a running or idle thread is
 * listed from its endpoint, never dropped. `states` filters the rows; the default lists every state but archived.
 */
/** The listed rows rendered from one ownership-filtered candidate set. */
export function listResult(
  current: ThreadHostView,
  candidates: Awaited<ReturnType<typeof listCandidates>>,
  states: readonly ThreadState[] | undefined,
  allScope: boolean | undefined,
  unread: readonly string[],
): ThreadToolResult {
  const { book, visible, listed, inactive, unanswered } = candidates
  const byHostAndId = new Map<string, (typeof book)[number]>()
  const byId = new Map<string, (typeof book)[number]>()
  for (const entry of book) {
    if (!byId.has(entry.thread_id)) byId.set(entry.thread_id, entry)
    if (entry.source_host !== null) {
      const hostKey = `${entry.source_host}\0${entry.thread_id}`
      if (!byHostAndId.has(hostKey)) byHostAndId.set(hostKey, entry)
    }
  }
  const entryOf = (session: ThreadHostSession) => {
    const id = session.durableSessionId ?? session.sessionId
    return session.socket === undefined ? byId.get(id) : byHostAndId.get(`${session.socket}\0${id}`)
  }
  const order = new Map(book.map((entry, index) => [entry.thread_id, index]))
  const shown = listedStates(states)
  const threads = [
    ...visible.map((session) => {
      const entry = entryOf(session)
      return rowNamed(summary(session, entry), entry?.name ?? session.name, entry?.title)
    }),
    ...inactive.map((entry) => rowNamed(degradedSummary(entry), entry.name, entry.title)),
  ]
    .filter((thread) => shown.has(thread.state))
    .sort(
      (left, right) =>
        (order.get(left.thread_id) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(right.thread_id) ?? Number.MAX_SAFE_INTEGER),
    )
    .map((thread) => threadRow(thread))
  const rowIds = new Set(threads.map((thread) => thread.thread))
  // An unread file's thread is inactive or archived (only its file knows which), so a filter showing either is partial.
  const dropped =
    shown.has("inactive") || shown.has("archived")
      ? unread.filter((id) => !listed.has(id) && !rowIds.has(id)).length
      : 0
  return {
    kind: "ok",
    threads,
    scope: allScope === true ? "all" : "workspace",
    host_counts: countHostAnswers(current),
    ...(dropped > 0 ? { inactive_truncated: true as const, inactive_dropped: dropped } : {}),
    ...(unanswered > 0 ? { listing: "incomplete" as const, unanswered_endpoints: unanswered } : {}),
  }
}

/** Names each listed thread's undelivered messages from this device's gateway store (#14428): how many, where, since when. */
export async function withBacklog(
  store: Pick<ThreadToolSurfaceOptions["store"], "backlogs">,
  listed: ThreadToolResult,
): Promise<ThreadToolResult> {
  if (listed.kind !== "ok" || !("threads" in listed) || listed.threads.length === 0) return listed
  let backlogs: Awaited<ReturnType<typeof store.backlogs>>
  try {
    backlogs = await store.backlogs(listed.threads.map((thread) => thread.thread))
  } catch (error) {
    // The backlog is an optional detail: a store that cannot be read (a newer schema, a worker that failed to start) never
    // costs the listing, which is how a stuck gateway is diagnosed, and the listing names why the backlog is missing.
    return { ...listed, backlog_error: error instanceof Error ? error.message : String(error) }
  }
  return {
    ...listed,
    threads: listed.threads.map((thread) => {
      const found = backlogs[thread.thread]
      if (found === undefined || found.oldest_at === null) return thread
      return {
        ...thread,
        backlog: {
          held: found.held,
          held_by_session: found.held_by_session,
          waiting_in_gateway: found.waiting_in_gateway,
          oldest_at: new Date(found.oldest_at).toISOString(),
        },
      }
    }),
  }
}

/** `thread_read`: the live transcript through the thread's control, wherever it is held; else its JSONL when its endpoint here is dead. */
export function liveItems(messages: readonly ThreadTranscriptEntry[]) {
  return messages.map(readItem)
}

/** A live session's transcript through the bounded reader; the same window rules on this device and on another one. */
export function liveReadResult(
  threadId: string,
  title: string | undefined,
  messages: readonly ThreadTranscriptEntry[],
  value: ThreadReadInput,
): ThreadToolResult {
  const live = readTranscript({ kind: "live", entries: () => messages }, readWindow(value))
  if (live.kind === "error") return { kind: "error", error: live.error }
  return {
    kind: "ok",
    thread: threadId,
    link: threadLink(threadId, title),
    items: liveItems(live.items),
    truncated: live.truncated,
    ...(live.next_cursor === null ? {} : { next_cursor: live.next_cursor }),
    source: live.source,
  }
}

/**
 * A thread with no live owner is read from its session file, the one a send to it finds (a closed thread, or one whose
 * endpoint is dead, which adds the endpoint's failure as `error_note`). Only a thread with no file here is
 * `not_resumable`.
 */
export async function readDegraded(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  threadId: string,
  value: ThreadReadInput,
): Promise<ThreadToolResult> {
  const entry = sendAddressBook(options, current, threadId, true).find((candidate) => candidate.thread_id === threadId)
  if (entry === undefined || entry.session_path === null)
    return failure("not_resumable", "The thread has no live owner.", "Retry when the target is live.")
  const reason = entry.host_unanswered && entry.surface === "tui" ? "host_not_answering" : undefined
  return readSessionFile(threadId, entry.title, entry.session_path, value, reason, entry.error_note)
}

/** Reuse the bounded file windows. Legacy forward pages load the whole file and need the same guard as get_messages. */
export async function readSessionFile(
  threadId: string,
  title: string | null | undefined,
  path: string,
  value: ThreadReadInput,
  reason?: ThreadFileReadReason,
  errorNote?: string,
): Promise<ThreadToolResult> {
  if (reason !== undefined) {
    if (value.cursor && isEntryCursor(value.cursor)) return staleEntryCursor()
    const direction = value.cursor && decodeTranscriptCursor(value.cursor)?.direction
    if ((value.from_start || direction === "forward" || direction === "older") && (await largeTranscript(path)))
      return { kind: "error", error: transcriptTooLarge() }
  }
  const durable = readTranscript({ kind: "jsonl", path, live_host_present: false, view: "messages" }, readWindow(value))
  if (durable.kind === "error") return { kind: "error", error: durable.error }
  return {
    kind: "ok",
    thread: threadId,
    link: threadLink(threadId, title),
    items: durable.items.map(readItem),
    truncated: durable.truncated,
    ...(durable.next_cursor === null ? {} : { next_cursor: durable.next_cursor }),
    source: durable.source,
    source_incomplete: durable.source_incomplete,
    ...(reason === undefined ? {} : { reason }),
    ...(errorNote === undefined ? {} : { error_note: errorNote }),
  }
}

export { listThreads } from "../sdk-core/reads"
