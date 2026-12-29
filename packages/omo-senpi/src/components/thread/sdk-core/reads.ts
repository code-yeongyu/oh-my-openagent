import { THREAD_CLIENT_UNAVAILABLE } from "../errors"
import { thrown } from "./failures"
import { addressReads } from "./resolution"
import { targetSession } from "../tools/internals"
import { liveReadResult, liveItems, readDegraded, readSessionFile, listResult, withBacklog } from "../tools/read-ops"
import {
  type ThreadFileReadReason,
  type ThreadReadInput,
  type ThreadToolResult,
  type ThreadWaitOutcome,
  type ThreadState,
  THREAD_LIST_KEYS as LIST_KEYS,
  THREAD_READ_KEYS as READ_KEYS,
  unknownKeys,
} from "../contracts"
import { locateControl } from "../control/locate"
import { createRelayControl, reopenParkedRow, listCandidates } from "../remote/lazy-ops"
import { listAcross } from "../remote/cross-device"
import { controlIdentity, controlRefusalOf, type SessionControl } from "../control/port"
import { isEntryCursor, staleEntryCursor } from "../paged-reader"
import { decodeTranscriptCursor, invalidReadCursor } from "../reader"
import { localReadFailure } from "../local-read-failure"
import { retirementOf } from "../retired"
import { retiredFailure } from "../retired-failure"
import { threadLink } from "../thread-link"
import { readProof, withReadProof } from "../tools/read-liveness"
import { conflictingWindow, NOT_WAITED, readWindow, withReduced } from "../tools/read-window"
import {
  type ThreadHostSession,
  type ThreadHostView,
  type ThreadToolSurfaceOptions,
  UNKNOWN_CALLER,
} from "../tools/ports"
import { withParentage, withReadParentage } from "../tools/parentage"
import { narrowListing } from "../tools/list-narrowing"
import { withEngineOutdated } from "../tools/engine-outdated"
import { type ThreadCoreContext } from "./context"
import { type LocatedThread } from "./located-types"
import { type Failure } from "./failures"
import { isReadCursor } from "../../../../../omo-native/bin/lib/thread-read-cursor.js"
import { workspaceDirectories } from "../addressing"
import { listDiskSessions } from "../disk-list"
type Scoped = { readonly all_scope?: boolean }

/** Where a session lives right now, as `omo daemon adopt` needs it. */
export type { LocatedThread } from "./located-types"

export type CoreListRequest = Scoped & {
  readonly state?: readonly ThreadState[]
  readonly children_of?: string
  readonly query?: string
  readonly limit?: number
  readonly idempotency_key?: string
  readonly workspace?: string
  readonly device?: string
  readonly project?: string
  readonly name?: string
  readonly archived?: boolean
}
export type CoreReadRequest = Scoped & {
  readonly thread: string
  readonly max_bytes?: number
  readonly cursor?: string
  readonly limit?: number
  readonly from_start?: boolean
}
export type CoreLocateResult = { readonly kind: "ok"; readonly thread: LocatedThread } | Failure
export type CoreResolveRequest = Scoped & { readonly address: string; readonly workspace?: string }
/** What the one resolver decided: the canonical address, the thread id and its device (null: this device, no account). */
export type CoreResolveResult =
  { readonly kind: "ok"; readonly thread: string; readonly id: string; readonly device: string | null } | Failure

const ARCHIVED_ONLY: readonly ThreadState[] = ["archived"]

/** Scope and filter before taking the limit, so omitted rows count only matching threads. */
export async function listInView(
  surface: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  request: CoreListRequest,
  acrossDevices: typeof listAcross = listAcross,
): Promise<ThreadToolResult> {
  const workspace = request.workspace
  const scoped = workspace === undefined ? surface : { ...surface, callerWorkspaceRoot: () => workspace }
  const states = request.archived === true && request.state === undefined ? ARCHIVED_ONLY : request.state
  const listed = await withEngineOutdated(
    await listThreads(scoped, current, request.all_scope, states),
    surface.installedEngineVersion,
  )
  const across = await acrossDevices(
    surface.remote,
    await withBacklog(surface.store, listed),
    request.all_scope === true,
    states,
  )
  const parentage = await withParentage(surface.store, across, request.children_of)
  const client = await import("#omo-thread-session-runtime").then(
    ({ threadOperations }) => threadOperations,
    () => undefined,
  )
  if (!client) return thrown(new Error(THREAD_CLIENT_UNAVAILABLE))
  const filtered = client.filterListing(parentage, request)
  return narrowListing(filtered, request.query, request.limit)
}

export function createReads(context: ThreadCoreContext) {
  const { options, surface, view } = context
  const list = (request: CoreListRequest = {}) =>
    context.guard(
      async () =>
        unknownKeys(request, [...LIST_KEYS, "workspace", "device", "project", "name", "archived"]) ??
        listInView(context.controls, await view(), request),
    )
  const read = (request: CoreReadRequest): Promise<ThreadToolResult> =>
    context.guard(
      async () =>
        unknownKeys(request, READ_KEYS) ??
        (request.cursor !== undefined && !isReadCursor(request.cursor) ? invalidReadCursor() : undefined) ??
        withReadParentage(
          surface.store,
          await readThread(
            { ...surface, ...(options.remote === undefined ? {} : { remote: options.remote }) },
            await view(),
            {
              thread: request.thread,
              max_bytes: request.max_bytes,
              cursor: request.cursor,
              limit: request.limit,
              from_start: request.from_start,
              all_scope: request.all_scope,
            },
            UNKNOWN_CALLER,
          ),
        ),
    )
  return { list, read, ...addressReads(context) }
}
export async function readThread(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  value: ThreadReadInput,
  callerId: string,
  signal?: AbortSignal,
): Promise<ThreadToolResult> {
  const refused = conflictingWindow(value)
  if (refused !== undefined) return refused
  if (value.wait_ms !== 0) return withReduced(await readLocated(options, current, value, callerId, signal), value)
  const { wait_ms: _zero, ...now } = value
  const read = withReduced(await readLocated(options, current, now, callerId, signal), value)
  return read.kind === "ok" && "items" in read ? { ...read, wait: NOT_WAITED } : read
}

async function readLocated(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  value: ThreadReadInput,
  callerId: string,
  signal?: AbortSignal,
): Promise<ThreadToolResult> {
  const located = await locateControl(options, current, value.thread, value.all_scope, callerId, "read")
  if (located.kind === "error") return located.result
  const proof = readProof(options, current, located)
  if (located.kind === "ended" && located.row !== undefined && options.remote !== undefined) {
    const sessions = options.sessionsDirectory?.()
    const durableId = located.row.durable_id
    const retired = sessions === undefined || durableId === undefined ? undefined : retirementOf(sessions, durableId)
    if (retired !== undefined) return retiredFailure(located.thread_id, retired, located.row.device)
    // omo#14799: a session another device parked is reopened there and read live, never answered not_resumable.
    const reopened = await reopenParkedRow(options.remote, located.row)
    if ("result" in reopened) return reopened.result
    return readLive(createRelayControl(options.remote, reopened.row, options.waitTimers), value, signal)
  }
  if (located.kind === "ended") return withReadProof(readDegraded(options, current, located.thread_id, value), proof)
  if (located.row !== undefined) return withReadProof(readLive(located.control, value, signal), proof)
  const id = located.control.thread_id
  const sessions = options.sessionsDirectory?.()
  const retired = sessions === undefined ? undefined : retirementOf(sessions, id)
  const result =
    retired === undefined
      ? await readLive(located.control, value, signal, targetSession(current, id)).catch((error: unknown) => ({
          kind: "error" as const,
          error: controlRefusalOf(error) ?? localReadFailure(error),
        }))
      : retiredFailure(id, retired)
  if (result.kind === "error") {
    try {
      const line = `[thread-read] thread=${encodeURIComponent(id)} code=${result.error.code} reason=${result.error.details?.reason ?? result.error.code}`
      void Promise.resolve(options.onReadFailure?.(line)).catch(() => undefined)
    } catch {
      // An unavailable diagnostic sink must not change the read.
    }
  }
  return withReadProof(result, proof)
}

/** `thread_read` of a live thread through its control: the optional wait, then one bounded slice. */
async function readLive(
  control: SessionControl,
  value: ThreadReadInput,
  signal?: AbortSignal,
  local?: ThreadHostSession,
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
  const path = local?.endpoint_kind === "tui" ? local.sessionPath : undefined
  const fallback = async (reason: ThreadFileReadReason, file: string) => {
    const read = await readSessionFile(control.thread_id, control.title, file, value, reason)
    return read.kind === "ok" && "items" in read && wait !== undefined ? { ...read, wait } : read
  }
  // Discovery already spent the socket budget. A fresh heartbeat proves ownership, not access to live messages.
  if (path && local?.busyTurn && wait === undefined) return fallback("host_busy", path)
  // Continue a file window against its original revision even if the terminal has since recovered.
  if (path && value.cursor) {
    const cursor = decodeTranscriptCursor(value.cursor)
    if (cursor?.direction === "file_tail" || cursor?.direction === "file_scan") return fallback("file_cursor", path)
  }
  let result: ThreadToolResult
  try {
    result =
      (await pagedReadResult(control, value)) ??
      liveReadResult(control.thread_id, control.title, await control.getMessages(), value)
  } catch (error) {
    if (!path || signal?.aborted) throw error
    const failure = controlRefusalOf(error) ?? localReadFailure(error)
    const reason = failure.details?.reason
    if (reason === "host_busy") return fallback("host_busy", path)
    if (reason === "request_timeout" || reason === "host_not_answering") return fallback("host_not_answering", path)
    return { kind: "error", error: failure }
  }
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
 * The slice its holder pages (#14047), or undefined when the read takes the whole transcript: the leg pages nothing,
 * the holder answers `unsupported`, or the cursor came from the whole-transcript reader. An entry cursor on a leg that
 * no longer pages is stale.
 */
async function pagedReadResult(control: SessionControl, value: ThreadReadInput): Promise<ThreadToolResult | undefined> {
  // A read from the first message pages forward over the whole transcript, which the holder's tail cannot answer.
  if (value.from_start === true) return undefined
  const entryCursor = value.cursor !== undefined && isEntryCursor(value.cursor)
  if (value.cursor !== undefined && !entryCursor) {
    // A file cursor cannot name a live position. Never load the entire live log to discover that.
    const cursor = decodeTranscriptCursor(value.cursor)
    return cursor?.direction === "file_scan" || cursor?.direction === "file_tail" ? staleEntryCursor() : undefined
  }
  const { tail_items: window } = readWindow(value)
  const page = await control.readEntryPage?.({
    ...(value.max_bytes === undefined ? {} : { max_bytes: value.max_bytes }),
    ...(value.cursor === undefined ? {} : { cursor: value.cursor }),
    ...(window === undefined ? {} : { window }),
  })
  if (page === undefined || page.kind === "unsupported") {
    if (!entryCursor) return undefined
    return staleEntryCursor()
  }
  if (page.kind === "error") return page
  return {
    kind: "ok",
    thread: control.thread_id,
    link: threadLink(control.thread_id, control.title),
    items: liveItems(page.messages),
    truncated: page.truncated,
    ...(page.next_cursor === null ? {} : { next_cursor: page.next_cursor }),
    source: "live_host",
  }
}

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
      : listDiskSessions(
          sessionsDirectory,
          // all_scope reads every workspace: the caller's workspace spellings (a git spawn) are not needed (#16107).
          allScope === true ? { all_scope: true } : { all_scope: allScope, workspaceRoots: workspaceDirectories(root) },
        )
  const candidates = await listCandidates(options, current, scanned, root, sessionsDirectory, allScope)
  return listResult(current, candidates, states, allScope, scanned.unread)
}
