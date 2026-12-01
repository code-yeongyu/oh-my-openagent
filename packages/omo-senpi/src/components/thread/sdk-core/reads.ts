import { resolve, type ResolvePrincipal } from "../address"
import { toThreadAddressEntries } from "../address-book"
import {
  THREAD_READ_DEFAULT_BYTES,
  THREAD_READ_MAX_BYTES,
  type ThreadResultSummary,
  type ThreadState,
  type ThreadToolResult,
} from "../contracts"
import { locateControl } from "../control/locate"
import { NOT_LIVE } from "../control/operations"
import { controlIdentity } from "../control/port"
import { takeWithinBudget } from "../read-budget"
import { listAcross } from "../remote/cross-device"
import { readReceipt } from "../remote/lazy-ops"
import { addressBook } from "../tools/internals"
import { UNKNOWN_CALLER } from "../tools/ports"
import { withParentage, withReadParentage } from "../tools/parentage"
import { withStructuredTurn } from "../tools/structured-turn"
import { listThreads, readThread, withBacklog } from "../tools/read-ops"
import type { ThreadCoreContext } from "./context"
import type { LocatedThread } from "./located-types"
import { type Failure, fail } from "./failures"
import { unknownKeys } from "../contracts"
import { isReadCursor } from "../../../../../omo-native/bin/lib/thread-read-cursor.js"
import { invalidReadCursor, type ThreadTranscriptEntry } from "../reader"

type Scoped = { readonly all_scope?: boolean }

/** Where a session lives right now, as `omo daemon adopt` needs it. */
export type { LocatedThread } from "./located-types"

export type CoreListRequest = Scoped & {
  readonly state?: readonly ThreadState[]
  readonly children_of?: string
  /** List as a caller in this workspace root would; `all_scope` widens past it as before. */
  readonly workspace?: string
  /** A device id, its name (case-insensitive), or `here` for this device. */
  readonly device?: string
  /** A thread's working directory, exactly. */
  readonly project?: string
  /** A thread's own name, case-insensitive; a fallback name (`unnamed`) never matches. */
  readonly name?: string
  /** true: archived threads only; false: none of them. */
  readonly archived?: boolean
  readonly idempotency_key?: string
}
export type CoreReadRequest = Scoped & {
  readonly thread: string
  readonly max_bytes?: number
  readonly cursor?: string
  /** An item id: only the items newer than it, oldest first (thread_read's `after`). */
  readonly after?: string
  /** The newest `limit` items of the read page, the slicing `omo thread read --limit` does; with `after`, the oldest. */
  readonly limit?: number
  readonly idempotency_key?: string
}
export type CoreReadAfterWaitRequest = Omit<CoreReadRequest, "limit" | "after"> & { readonly wait_ms: number }
export type CoreReceiptRequest = Scoped & { readonly thread: string; readonly delivery_id: string }
export type CoreMessagesRequest = { readonly thread: string; readonly max_bytes?: number }
export type CoreMessagesResult =
  | {
      readonly kind: "ok"
      readonly thread: string
      readonly device?: string
      /** The newest messages that fit `max_bytes`, oldest first. */
      readonly messages: readonly ThreadTranscriptEntry[]
      /** Older messages did not fit the budget; `total_items` counts them all. */
      readonly truncated: boolean
      readonly total_items: number
      readonly max_bytes: number
      /** The asked budget passed the 1 MiB cap, so the read took the cap (design amendment 24: clamped, never refused). */
      readonly clamped?: true
    }
  | Failure
export type CoreLocateResult = { readonly kind: "ok"; readonly thread: LocatedThread } | Failure
export type CoreResolveRequest = Scoped & { readonly address: string; readonly workspace?: string }
/** What the one resolver decided: the canonical address, the thread id and its device (null: this device, no account). */
export type CoreResolveResult =
  { readonly kind: "ok"; readonly thread: string; readonly id: string; readonly device: string | null } | Failure

const LIST_KEYS = [
  "all_scope",
  "state",
  "children_of",
  "workspace",
  "device",
  "project",
  "name",
  "archived",
  "idempotency_key",
] as const
const READ_KEYS = ["thread", "max_bytes", "cursor", "after", "all_scope", "limit", "idempotency_key"] as const
const READ_AFTER_WAIT_KEYS = ["thread", "wait_ms", "max_bytes", "cursor", "all_scope", "idempotency_key"] as const
const RECEIPT_KEYS = ["thread", "delivery_id", "all_scope"] as const
const MESSAGES_KEYS = ["thread", "max_bytes"] as const
const LOCATE_KEYS = ["thread", "all_scope"] as const
const RESOLVE_KEYS = ["address", "all_scope", "workspace"] as const

const ARCHIVED_ONLY: readonly ThreadState[] = ["archived"]

/** The remote module listing's filters (device, project, name, archived) over the thread listing's rows (#14951). */
function filtered(result: ThreadToolResult, request: CoreListRequest): ThreadToolResult {
  if (result.kind !== "ok" || !("threads" in result)) return result
  const device = request.device?.toLowerCase()
  const name = request.name?.toLowerCase()
  const keep = (row: ThreadResultSummary) =>
    (device === undefined ||
      (device === "here"
        ? row.device === undefined
        : row.device?.toLowerCase() === device || row.machine?.toLowerCase() === device)) &&
    (request.project === undefined || row.cwd === request.project) &&
    (name === undefined || (row.unnamed !== true && row.name.toLowerCase() === name)) &&
    (request.archived === undefined || (row.state === "archived") === request.archived)
  return { ...result, threads: result.threads.filter(keep) }
}

/**
 * The newest `limit` items of a read page; the page's cursor and budget are the read's own. A read `after` an item keeps
 * the OLDEST `limit` items instead and says it was truncated, so continuing after its last id skips nothing.
 */
function newest(result: ThreadToolResult, limit: number | undefined, after: string | undefined): ThreadToolResult {
  if (limit === undefined || result.kind !== "ok" || !("items" in result)) return result
  if (after === undefined)
    return { ...result, items: result.items.slice(Math.max(0, result.items.length - limit)) } as ThreadToolResult
  if (result.items.length <= limit) return result
  return { ...result, items: result.items.slice(0, limit), truncated: true } as ThreadToolResult
}

export function createReads(context: ThreadCoreContext) {
  const { options, principal, store, surface, view, controls } = context
  const readOptions = { ...surface, ...(options.remote === undefined ? {} : { remote: options.remote }) }
  const list = (request: CoreListRequest = {}): Promise<ThreadToolResult> =>
    context.guard(async () => {
      const refused = unknownKeys(request, LIST_KEYS)
      if (refused !== undefined) return refused
      const { workspace } = request
      const scoped = workspace === undefined ? surface : { ...surface, callerWorkspaceRoot: () => workspace }
      // archived: true asks for the rows the default states leave out; the filter then keeps only those.
      const states = request.archived === true && request.state === undefined ? ARCHIVED_ONLY : request.state
      return await context.keyed(
        "thread_list",
        request,
        request.idempotency_key,
        async () =>
          filtered(
            await withParentage(
              surface.store,
              await listAcross(
                options.remote,
                await withBacklog(surface.store, await listThreads(scoped, await view(), request.all_scope, states)),
                request.all_scope === true,
                states,
              ),
              request.children_of,
            ),
            request,
          ),
        { read: true },
      )
    })
  // thread_read's bounded read (and, with wait_ms, its wait branch): the tool's own body over this core's view.
  const readOnce = async (request: Omit<CoreReadRequest, "limit"> & { readonly wait_ms?: number }) => {
    const current = await view()
    return withReadParentage(
      surface.store,
      withStructuredTurn(
        readOptions,
        current,
        await readThread(
          readOptions,
          current,
          {
            thread: request.thread,
            max_bytes: request.max_bytes,
            cursor: request.cursor,
            ...(request.after === undefined ? {} : { after: request.after }),
            all_scope: request.all_scope,
            ...(request.wait_ms === undefined ? {} : { wait_ms: request.wait_ms }),
          },
          UNKNOWN_CALLER,
        ),
        request.cursor,
      ),
    )
  }
  const badCursor = (cursor: string | undefined) =>
    cursor !== undefined && !isReadCursor(cursor) ? invalidReadCursor() : undefined
  const read = (request: CoreReadRequest): Promise<ThreadToolResult> =>
    context.guard(async () => {
      // With after, a cursor is refused for being there at all (read_after_with_cursor), never for its shape.
      const refused =
        unknownKeys(request, READ_KEYS) ?? badCursor(request.after === undefined ? request.cursor : undefined)
      if (refused !== undefined) return refused
      return await context.keyed(
        "thread_read",
        request,
        request.idempotency_key,
        async () => newest(await readOnce(request), request.limit, request.after),
        { read: true },
      )
    })
  const readAfterWait = (request: CoreReadAfterWaitRequest): Promise<ThreadToolResult> =>
    context.guard(async () => {
      const refused = unknownKeys(request, READ_AFTER_WAIT_KEYS) ?? badCursor(request.cursor)
      if (refused !== undefined) return refused
      return await context.keyed("thread_read", request, request.idempotency_key, () => readOnce(request), {
        read: true,
      })
    })
  // thread_read's receipt branch for this script: the outcome of its own delivery to that exact thread, read before any
  // view (no conversation read, nothing sent, nothing woken). Its deliveries here are keyed by `cli:<uid>`; those to
  // another device were the person's own prompt, retained under `person:<uid>` (sdk-send.ts).
  const receipt = (request: CoreReceiptRequest): Promise<ThreadToolResult> =>
    context.guard(
      async () =>
        unknownKeys(request, RECEIPT_KEYS) ??
        (await readReceipt(
          store,
          options.remote,
          `person:${options.uid}`,
          request.thread,
          request.delivery_id,
          (surface.now ?? store.now)(),
          principal,
        )),
    )
  // The engine's message list of a live thread, wherever it is held (no tool has it: a session reads the bounded
  // transcript), cut to the read's own byte budget from the newest message back; a thread no engine holds answers as
  // every control does.
  const messages = (request: CoreMessagesRequest): Promise<CoreMessagesResult> =>
    context.guard(async () => {
      const refused = unknownKeys(request, MESSAGES_KEYS)
      if (refused !== undefined) return refused
      const asked = request.max_bytes
      if (asked !== undefined && (!Number.isSafeInteger(asked) || asked < 1))
        return fail(
          "invalid_arguments",
          "max_bytes must be a whole number of at least 1.",
          "Pass max_bytes of at least 1, or leave it out for the 128 KiB default.",
          { field: "max_bytes" },
        )
      const clamped = asked !== undefined && asked > THREAD_READ_MAX_BYTES
      const maxBytes = clamped ? THREAD_READ_MAX_BYTES : (asked ?? THREAD_READ_DEFAULT_BYTES)
      const located = await locateControl(controls, await view(), request.thread, undefined, UNKNOWN_CALLER)
      if (located.kind === "error") return located.result as Failure
      if (located.kind === "not_live") return NOT_LIVE as Failure
      const all = await located.control.getMessages()
      const { selected } = takeWithinBudget(all, maxBytes, "end")
      return {
        kind: "ok",
        ...controlIdentity(located.control),
        messages: selected,
        truncated: selected.length < all.length,
        total_items: all.length,
        max_bytes: maxBytes,
        ...(clamped ? { clamped: true as const } : {}),
      } as const
    })
  const locate = (
    request: Scoped & { readonly thread: string },
    principal: ResolvePrincipal = { kind: "script" },
  ): Promise<CoreLocateResult> =>
    context.guard(async () => {
      const refused = unknownKeys(request, LOCATE_KEYS)
      if (refused !== undefined) return refused
      const current = await view()
      const book = toThreadAddressEntries(addressBook(surface, current))
      const resolved = await resolve(
        { remote: options.remote, workspace: surface.callerWorkspaceRoot(), book: () => book },
        request.thread,
        { operation: "locate", principal, scope: { all_scope: request.all_scope }, probe: true },
      )
      if (resolved.kind === "error") return { kind: "error", error: resolved } as const
      // A thread on another device: the same located shape, carrying its device and the address every tool takes.
      if (resolved.holder.kind === "device") {
        const { thread_id, name, cwd, status } = resolved.entry
        return {
          kind: "ok",
          thread: {
            thread_id,
            title: name,
            cwd,
            status,
            session_path: null,
            endpoint: null,
            surface: null,
            alive: status === "live",
            device: resolved.holder.row.device,
            address: resolved.thread,
          },
        } as const
      }
      const entries = addressBook(surface, current).filter((entry) => entry.thread_id === resolved.id)
      const entry = entries.find((candidate) => candidate.alive) ?? entries[0]
      if (entry === undefined)
        return fail(
          "not_found",
          `Thread ${resolved.id} is not in the address book.`,
          "Run omo thread list --all-scope.",
        )
      const { thread_id, title, cwd, status, session_path, endpoint, surface: where, alive } = entry
      return {
        kind: "ok",
        thread: { thread_id, title, cwd, status, session_path, endpoint, surface: where, alive },
      } as const
    })
  /** threads.resolve's decision (design section 5, ruling A): the one resolver, the caller's scope and workspace. */
  const resolveThread = (
    request: CoreResolveRequest,
    principal: ResolvePrincipal = { kind: "script" },
  ): Promise<CoreResolveResult> =>
    context.guard(async () => {
      const refused = unknownKeys(request, RESOLVE_KEYS)
      if (refused !== undefined) return refused
      const book = toThreadAddressEntries(addressBook(surface, await view()))
      const resolved = await resolve(
        {
          remote: options.remote,
          workspace: request.workspace ?? surface.callerWorkspaceRoot(),
          book: () => book,
        },
        request.address,
        { operation: "resolve", principal, scope: { all_scope: request.all_scope }, probe: true },
      )
      if (resolved.kind === "error") return { kind: "error", error: resolved } as const
      return { kind: "ok", thread: resolved.thread, id: resolved.id, device: resolved.device?.id ?? null } as const
    })
  /**
   * devices.resolve's decision (design section 4.6, the resolution calls): the remote client's device resolver over the
   * account's roster, answered as the client answers it; undefined when this core reaches no account.
   */
  const resolveDevice = async (device: string) =>
    options.remote === undefined ? undefined : await options.remote.client.devices.resolve(device)
  return { list, read, readAfterWait, receipt, messages, locate, resolveThread, resolveDevice }
}
