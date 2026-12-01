import { toThreadAddressEntries } from "../address-book"
import { workspaceDirectories, workspaceEntries } from "../addressing"
import type { ThreadReadInput, ThreadState, ThreadToolResult, ThreadWaitOutcome } from "../contracts"
import { listDiskSessions } from "../disk-list"
import { publishedClaims } from "../remote/lazy-ops"
import { locateControl } from "../control/locate"
import {
  createRelayControl,
  liveReadResult as liveReadSlice,
  readArgumentsRefusal,
  readLiveSlice,
  readSessionFile,
  reopenParkedRow,
} from "../remote/lazy-ops"
import { controlIdentity, controlRefusalOf, type SessionControl } from "../control/port"
import type { ThreadTranscriptEntry } from "../reader"
import { retirementOf } from "../retired"
import { retiredFailure } from "../retired-failure"
import { addressBook, degradedSummary, failure, rowNamed, sendAddressBook, summary } from "./internals"
import { readProof, withReadProof } from "./read-liveness"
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
 * listed from its endpoint, never dropped. `states` filters the rows; the default lists every state but archived and retired.
 */
export async function listThreads(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  allScope: boolean | undefined,
  states?: readonly ThreadState[],
): Promise<ThreadToolResult> {
  const root = options.callerWorkspaceRoot()
  const sessionsDirectory = options.sessionsDirectory?.()
  const scanned =
    sessionsDirectory === undefined
      ? { sessions: [], unread: [] }
      : listDiskSessions(sessionsDirectory, { all_scope: allScope, workspaceRoots: workspaceDirectories(root) })
  const book = addressBook(options, current, [
    ...scanned.sessions,
    ...(sessionsDirectory === undefined ? [] : await publishedClaims(options, current, sessionsDirectory)),
  ])
  const scoped = workspaceEntries(toThreadAddressEntries(book), root)
  const inScope = (threadId: string) => allScope === true || scoped.some((entry) => entry.thread_id === threadId)
  const visible = current.sessions.filter((session) => inScope(session.durableSessionId ?? session.sessionId))
  const listed = new Set(visible.map((session) => session.durableSessionId ?? session.sessionId))
  const entryOf = (session: ThreadHostSession) =>
    book.find(
      (entry) =>
        entry.thread_id === (session.durableSessionId ?? session.sessionId) &&
        entry.source_host === (session.socket ?? entry.source_host),
    )
  const scannedIds = new Set(scanned.sessions.map((session) => session.durable_id))
  const inactive = book.filter(
    (entry) =>
      entry.status !== "live" &&
      (entry.error_note !== undefined || scannedIds.has(entry.thread_id)) &&
      !listed.has(entry.thread_id) &&
      inScope(entry.thread_id),
  )
  // A thread closed for good (thread_close, a takeover, the engine's own retirement) is retired, not resumable (#16053).
  const retired = (threadId: string): boolean =>
    sessionsDirectory !== undefined && retirementOf(sessionsDirectory, threadId) !== undefined
  const order = new Map(book.map((entry, index) => [entry.thread_id, index]))
  const shown = listedStates(states)
  const threads = [
    ...visible.map((session) => {
      const entry = entryOf(session)
      return rowNamed(summary(session, entry), entry?.name ?? session.name, entry?.title)
    }),
    ...inactive.map((entry) => rowNamed(degradedSummary(entry, retired(entry.thread_id)), entry.name, entry.title)),
  ]
    .filter((thread) => shown.has(thread.state))
    .sort(
      (left, right) =>
        (order.get(left.thread_id) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(right.thread_id) ?? Number.MAX_SAFE_INTEGER),
    )
    .map((thread) => threadRow(thread))
  const rowIds = new Set(threads.map((thread) => thread.thread))
  // An unread file's thread is inactive, archived or retired (only its files know which), so a filter showing any is partial.
  const dropped =
    shown.has("inactive") || shown.has("archived") || shown.has("retired")
      ? scanned.unread.filter((id) => !listed.has(id) && !rowIds.has(id)).length
      : 0
  // An endpoint that did not answer (timed out, an auth or protocol failure) may hold threads this listing reads from their
  // files as inactive; one known dead (its socket gone or refusing) holds none, so only the former makes it partial (#14308).
  const unanswered = current.hosts.filter(
    (host) => (host.error !== undefined || host.alive === false) && host.reason !== "dead",
  ).length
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

/**
 * `thread_read`: the live transcript through the thread's control, wherever it is held; else its JSONL when its endpoint
 * here is dead. The slice itself (the reader, item ids, `after`) runs in the thread client sidecar (`read-slices.ts`).
 */
export async function readThread(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  value: ThreadReadInput,
  callerId: string,
  signal?: AbortSignal,
): Promise<ThreadToolResult> {
  const refused = await readArgumentsRefusal(value)
  if (refused !== undefined) return refused
  const located = await locateControl(options, current, value.thread, value.all_scope, callerId)
  if (located.kind === "error") return located.result
  const proof = readProof(options, current, located)
  if (located.kind === "not_live" && located.row !== undefined && options.remote !== undefined) {
    const sessions = options.sessionsDirectory?.()
    const durableId = located.row.durable_id
    const retired = sessions === undefined || durableId === undefined ? undefined : retirementOf(sessions, durableId)
    if (retired !== undefined) return retiredFailure(located.thread_id, retired, located.row.device)
    // omo#14799: a session another device parked is reopened there and read live, never answered not_resumable.
    const reopened = await reopenParkedRow(options.remote, located.row)
    if ("result" in reopened) return reopened.result
    return readLive(createRelayControl(options.remote, reopened.row), value, signal)
  }
  if (located.kind === "not_live") return withReadProof(readDegraded(options, current, located.thread_id, value), proof)
  return withReadProof(readLive(located.control, value, signal), proof)
}

/** `thread_read` of a live thread through its control: the optional wait, then one bounded slice. */
async function readLive(
  control: SessionControl,
  value: ThreadReadInput,
  signal?: AbortSignal,
): Promise<ThreadToolResult> {
  let wait: ThreadWaitOutcome | undefined
  if (value.wait_ms !== undefined) {
    try {
      wait = await control.waitSettled(value.wait_ms, signal)
    } catch (error) {
      const refusal = controlRefusalOf(error)
      if (refusal === undefined) throw error
      return { kind: "error", error: refusal }
    }
  }
  const result = await readLiveSlice(control, value)
  if (result.kind !== "ok") return result
  const preset = await presetInUse(control)
  return {
    ...result,
    ...controlIdentity(control),
    ...(preset === undefined ? {} : { permission_preset: preset }),
    ...(wait === undefined ? {} : { wait }),
  }
}

/**
 * The approval mode the live session runs in (FAP: thread_read reports the preset in use). A read never fails for it:
 * a leg that cannot say, or a state read that fails, leaves the field out.
 */
async function presetInUse(control: SessionControl): Promise<string | undefined> {
  try {
    return await control.getPermissionPreset?.()
  } catch {
    return undefined
  }
}

/**
 * A live session's whole transcript (`get_messages`) through the bounded reader; the same window rules on this device and
 * on another one. It runs in the thread client sidecar (`read-slices.ts`).
 */
export async function liveReadResult(
  threadId: string,
  title: string | undefined,
  messages: readonly ThreadTranscriptEntry[],
  value: ThreadReadInput,
): Promise<ThreadToolResult> {
  return await liveReadSlice(threadId, title, messages, value)
}

/**
 * A thread with no live owner is read from its session file, the one a send to it finds (a closed thread, or one whose
 * endpoint is dead, which adds the endpoint's failure as `error_note`). Only a thread with no file here is
 * `not_resumable`.
 */
async function readDegraded(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  threadId: string,
  value: ThreadReadInput,
): Promise<ThreadToolResult> {
  const entry = sendAddressBook(options, current, threadId, true).find((candidate) => candidate.thread_id === threadId)
  if (entry === undefined || entry.session_path === null)
    return failure("not_resumable", "The thread has no live owner.", "Retry when the target is live.")
  const { session_path } = entry
  return await readSessionFile(threadId, { ...entry, session_path }, value)
}
