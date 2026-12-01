import type { AgentToolResult, ToolDefinition } from "@code-yeongyu/senpi"
import { rowName } from "@oh-my-opencode/thread-address-core"
import {
  assembleAddressBook,
  findDiskSessions,
  toThreadAddressEntries,
  type AddressEndpoint,
  type AddressEntry,
  type DiskSession,
  type ThreadSurface,
} from "../address-book"
import { namesAnEntry, workspaceDirectories, type ThreadAddressEntry } from "../addressing"
import type {
  ThreadActivity,
  ThreadModel,
  ThreadRetryWait,
  ThreadState,
  ThreadToolName,
  ThreadToolResult,
  ThreadTranscriptItem,
} from "../contracts"
import { inSendResultOrder } from "../contracts/send-result-order"
import { threadToolFailure, type ThreadErrorCode } from "../errors"
import { THREAD_TOOL_EXPOSURE, THREAD_TOOL_METADATA } from "../metadata"
import { readSessionFacts, threadTitle } from "../session-facts"
import { threadLink } from "../thread-link"
import {
  type ThreadHostSession,
  type ThreadHostView,
  type ThreadHostViewRequest,
  type ThreadSessionPort,
  type ThreadToolSurfaceOptions,
} from "./ports"
import { activityDetail, retryWait, threadModel, threadState } from "./thread-state"
import { claimedRowProof, engineRowProof } from "./row-liveness"

// biome-ignore lint/suspicious/noExplicitAny: the tool definitions are heterogeneous by design.
export type AnyTool = ToolDefinition<any, any>
export type ToolOutput = AgentToolResult<{ readonly result: ThreadToolResult }>

export function failure(
  code: ThreadErrorCode,
  message: string,
  next: string,
  details?: Readonly<Record<string, unknown>>,
): ThreadToolResult {
  return { kind: "error", error: threadToolFailure(code, message, next, details) }
}

/** A new thread's create already finds an existing thread in every workspace, so only `all_scope: false` is refused. */
export function createScopeRefusal(): ThreadToolResult {
  return failure(
    "invalid_arguments",
    "A create finds an existing thread in every workspace and on every device; all_scope false cannot narrow it. Nothing was done.",
    "Create without all_scope, or with all_scope true.",
    { field: "all_scope" },
  )
}

/**
 * The receipt note of a thread_create left uncertain (#14569): its first uncertain answer's message and details (the
 * reason, a worktree it kept, a cleanup), so a retry answers that cause and can finish what the first run made.
 */
export function uncertainNote(error: { readonly message: string; readonly details?: unknown }): string {
  return JSON.stringify({ message: error.message, ...(error.details === undefined ? {} : { details: error.details }) })
}

/** A receipt note as `uncertainNote` wrote it; any other note is its own message, with no details. */
export function noteCause(note: string): {
  readonly message: string
  readonly details?: Readonly<Record<string, unknown>>
} {
  if (note.startsWith("{"))
    try {
      const parsed: unknown = JSON.parse(note)
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        typeof (parsed as { message?: unknown }).message === "string"
      ) {
        const { message, details } = parsed as { message: string; details?: unknown }
        return typeof details === "object" && details !== null && !Array.isArray(details)
          ? { message, details: details as Readonly<Record<string, unknown>> }
          : { message }
      }
    } catch {
      // Not a structured note: the text is the message.
    }
  return { message: note }
}

/** The answer to an operation whose earlier run under the same key may have acted: read before retrying. */
export function uncertainFailure(note: string | null): ThreadToolResult {
  const cause = note === null ? undefined : noteCause(note)
  return failure(
    "idempotency_uncertain",
    "The earlier operation may have been delivered.",
    "Read the target transcript before deciding whether to retry.",
    cause === undefined
      ? undefined
      : { error_note: cause.message, ...(cause.details === undefined ? {} : { first_cause: cause.details }) },
  )
}

export function output(answer: ThreadToolResult): ToolOutput {
  const result = "delivery" in answer ? inSendResultOrder(answer) : answer
  return {
    content: [{ type: "text", text: JSON.stringify(result) }],
    details: { result },
    ...(result.kind === "error" ? { isError: true } : {}),
  }
}

export type ThreadToolSummary = Omit<
  ThreadHostSession,
  | "name"
  | "status"
  | "createdAt"
  | "updatedAt"
  | "created_at"
  | "updated_at"
  | "archived"
  | "activity"
  | "error_code"
  | "turn_id"
  | "model"
  | "waiting"
> & {
  readonly thread_id: string
  readonly name: string
  /** Deprecated beside `state`: `resumable` when no engine holds the thread, else `live`. */
  readonly status: "live" | "resumable"
  readonly state: ThreadState
  readonly liveness?: import("./row-liveness").RowLiveness
  readonly verification?: "unverified"
  /** The engine's finer activity of a held thread (senpi#6688); `state` folds it. */
  readonly activity?: ThreadActivity
  /** With `errored`: the failed turn's category. */
  readonly error_code?: string
  /** The current or most recent turn's id. */
  readonly turn_id?: string
  /** A running thread asleep between provider retries (senpi#7025). */
  readonly waiting_on?: ThreadRetryWait
  readonly model?: ThreadModel
  readonly created_at: string
  readonly updated_at: string | null
  readonly endpoint?: AddressEndpoint | null
  readonly surface?: ThreadSurface | null
  /** `[title](omo-thread://v1/<thread_id>)` (`thread-link.ts`): paste it when telling the user about this thread. */
  readonly link: string
}

export type ThreadToolMetadata = {
  readonly name: string
  readonly label: string
  readonly description: string
  readonly exposure: typeof THREAD_TOOL_EXPOSURE
}

export function metadata(name: ThreadToolName): ThreadToolMetadata {
  const entry = THREAD_TOOL_METADATA.find((candidate) => candidate.name === name)
  if (entry === undefined) throw new Error(`missing thread metadata for ${name}`)
  return { name: entry.name, label: entry.label, description: entry.description, exposure: entry.exposure }
}

/**
 * One thread as the tools report it. The address book entry, when there is one, supplies what the
 * endpoint may not report: the real name (else the first user message's opening - never the durable
 * id), the header's creation time and the last entry's time, the endpoint and the surface.
 */
export function summary(session: ThreadHostSession, entry?: AddressEntry): ThreadToolSummary {
  const id = session.durableSessionId ?? session.sessionId
  const {
    name: _name,
    createdAt: _createdAt,
    updatedAt: _updatedAt,
    created_at: _created,
    updated_at: _updated,
    archived,
    activity,
    error_code,
    turn_id,
    model,
    waiting,
    ...rest
  } = session
  const created = entry?.created_at ?? session.created_at ?? session.createdAt ?? new Date().toISOString()
  const held = session.status !== "closed" && entry?.alive !== false
  const opening = session.status === "opening"
  return {
    ...rest,
    thread_id: id,
    name: entry?.title ?? threadTitle(session.name, null) ?? "",
    status: held ? "live" : "resumable",
    ...engineRowProof(threadState({ archived, held, activity, opening }), session),
    ...(opening ? { controls: [] } : {}),
    ...threadModel(model),
    ...activityDetail(held && !opening && archived !== true, activity, error_code, turn_id),
    ...retryWait(held && !opening && archived !== true && activity === "running", waiting),
    created_at: created,
    updated_at: entry === undefined ? (session.updated_at ?? session.updatedAt ?? created) : entry.updated_at,
    ...(entry === undefined ? {} : { endpoint: entry.endpoint, surface: entry.surface }),
    link: threadLink(id, entry?.title ?? threadTitle(session.name, null)),
  }
}

/**
 * A listed thread named by the one rule another device's rows take (thread-address-core `rowName`): its name, else its
 * first message, else its folder, marked `unnamed`, because only a real name is an address.
 */
export function rowNamed<T extends ThreadToolSummary>(
  thread: T,
  name: string | null | undefined,
  firstMessage: string | null | undefined,
): T & { readonly unnamed?: true } {
  const shown = rowName({ name, first_message: firstMessage, folder: thread.cwd })
  return {
    ...thread,
    name: shown.name,
    ...(shown.unnamed ? { unnamed: true as const } : {}),
    link: threadLink(thread.thread_id, shown.name),
  }
}

/**
 * One call's view of the host. A multi-endpoint surface answers it whole (`listView`); a host that
 * reaches one endpoint is that endpoint's listing, exactly as before endpoints were enumerated.
 * With `offline`, an endpoint that does not answer is a host without sessions, never a throw.
 */
export async function hostView(
  options: Omit<ThreadToolSurfaceOptions, "store">,
  request: ThreadHostViewRequest = {},
): Promise<ThreadHostView> {
  if (options.host.listView !== undefined) return await options.host.listView(request)
  let sessions: readonly ThreadHostSession[]
  try {
    sessions = await options.host.listSessions()
  } catch (error) {
    if (request.offline !== true) throw error
    return { sessions: [], hosts: [{ socket: options.host.socket, error }], disk: [] }
  }
  return { sessions, hosts: [{ socket: options.host.socket, list_sessions: { sessions } }], disk: [] }
}

export function addressBook(
  options: Omit<ThreadToolSurfaceOptions, "store">,
  view: ThreadHostView,
  extra: readonly DiskSession[] = [],
): AddressEntry[] {
  return assembleAddressBook(view.hosts, [...(options.diskSessions?.() ?? []), ...view.disk, ...extra], {
    facts: readSessionFacts,
  })
}

/**
 * The address book a send resolves `address` against: the endpoints' entries, plus - only when the
 * address names none of them - the session files on disk it names. A session no endpoint lists (its
 * terminal exited, was killed or stopped before this process saw it) is then still found by id or
 * name; its entry has no endpoint, so the gateway queues the send offline. Ambiguity and scope are
 * judged over the same entries as always. An exact durable id wins over every name, live or on disk:
 * when no endpoint lists the id, its session file is looked up even if a live session's name matches.
 */
export function sendAddressBook(
  options: Omit<ThreadToolSurfaceOptions, "store">,
  view: ThreadHostView,
  address: string,
  allScope?: boolean,
): AddressEntry[] {
  const book = addressBook(options, view)
  const sessionsDirectory = options.sessionsDirectory?.()
  if (sessionsDirectory === undefined || address === "self") return book
  const known = new Set(book.map((entry) => entry.durable_id))
  if (known.has(address)) return book
  const root = options.callerWorkspaceRoot()
  const idOnly = namesAnEntry(toThreadAddressEntries(book), address, { all_scope: allScope, callerWorkspaceRoot: root })
  const found = findDiskSessions(sessionsDirectory, address, {
    all_scope: allScope,
    workspaceRoots: workspaceDirectories(root),
    id_only: idOnly,
  }).filter((session) => !known.has(session.durable_id))
  return found.length === 0 ? book : addressBook(options, view, found)
}

/** This device's send address book as the resolver asks it, for one address part at a time (`ResolveContext.localFor`). */
export const sendBookFor =
  (options: Omit<ThreadToolSurfaceOptions, "store">, view: ThreadHostView) =>
  (address: string): ThreadAddressEntry[] =>
    toThreadAddressEntries(sendAddressBook(options, view, address, true))

/** A thread listed from disk because its endpoint is dead: resumable, addressed by its durable id. */
export function degradedSummary(entry: AddressEntry): ThreadToolSummary & { readonly error_note?: string } {
  return {
    sessionId: entry.durable_id,
    durableSessionId: entry.durable_id,
    ...(entry.session_path === null ? {} : { sessionPath: entry.session_path }),
    ...(entry.source_host === null ? {} : { socket: entry.source_host }),
    cwd: entry.cwd,
    thread_id: entry.thread_id,
    name: entry.title ?? "",
    status: "resumable",
    ...claimedRowProof(threadState({ archived: entry.archived, held: false }), entry),
    created_at: entry.created_at,
    updated_at: entry.updated_at,
    endpoint: entry.endpoint,
    surface: entry.surface,
    link: threadLink(entry.thread_id, entry.title),
    ...(entry.error_note === undefined ? {} : { error_note: entry.error_note }),
  }
}

/** The per-session methods of the endpoint that listed `session`: routing ids are only unique per endpoint. */
export function sessionPort(options: ThreadToolSurfaceOptions, session: ThreadHostSession): ThreadSessionPort {
  return session.socket !== undefined && options.host.endpoint !== undefined
    ? options.host.endpoint(session.socket)
    : options.host
}

export function routingId(session: ThreadHostSession): string {
  return session.sessionId
}

/** One role vocabulary for both read paths: engine `toolResult` is `tool`; every other non-chat kind is `system`. */
export function transcriptRole(role: unknown): ThreadTranscriptItem["role"] {
  if (role === "user" || role === "assistant") return role
  return role === "toolResult" ? "tool" : "system"
}

export function targetSession(view: ThreadHostView, durableId: string): ThreadHostSession | undefined {
  return view.sessions.find((session) => (session.durableSessionId ?? session.sessionId) === durableId)
}
