import { resolve, type ResolvePrincipal } from "../address"
import { toThreadAddressEntries } from "../address-book"
import type { ThreadState, ThreadToolResult } from "../contracts"
import { listAcross } from "../remote/cross-device"
import { addressBook } from "../tools/internals"
import { UNKNOWN_CALLER } from "../tools/ports"
import { withParentage, withReadParentage } from "../tools/parentage"
import { withStructuredTurn } from "../tools/structured-turn"
import { listThreads, readThread, withBacklog } from "../tools/read-ops"
import { narrowListing } from "../tools/list-narrowing"
import type { ThreadCoreContext } from "./context"
import type { LocatedThread } from "./located-types"
import { type Failure, fail, guarded } from "./failures"
import { THREAD_LIST_KEYS as LIST_KEYS, THREAD_READ_KEYS as READ_KEYS, unknownKeys } from "../contracts"
import { isReadCursor } from "../../../../../omo-native/bin/lib/thread-read-cursor.js"
import { invalidReadCursor } from "../reader"

type Scoped = { readonly all_scope?: boolean }

/** Where a session lives right now, as `omo daemon adopt` needs it. */
export type { LocatedThread } from "./located-types"

export type CoreListRequest = Scoped & {
  readonly state?: readonly ThreadState[]
  readonly children_of?: string
  readonly query?: string
  readonly limit?: number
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

const LOCATE_KEYS = ["thread", "all_scope"] as const
const RESOLVE_KEYS = ["address", "all_scope", "workspace"] as const

export function createReads(context: ThreadCoreContext) {
  const { options, surface, view } = context
  const list = (request: CoreListRequest = {}): Promise<ThreadToolResult> =>
    guarded(
      async () =>
        unknownKeys(request, LIST_KEYS) ??
        narrowListing(
          await withParentage(
            surface.store,
            await listAcross(
              options.remote,
              await withBacklog(surface.store, listThreads(surface, await view(), request.all_scope, request.state)),
              request.all_scope === true,
              request.state,
            ),
            request.children_of,
          ),
          request.query,
          request.limit,
        ),
    )
  const read = (request: CoreReadRequest): Promise<ThreadToolResult> =>
    guarded(
      async () =>
        unknownKeys(request, READ_KEYS) ??
        (request.cursor !== undefined && !isReadCursor(request.cursor) ? invalidReadCursor() : undefined) ??
        (await (async () => {
          const readSurface = { ...surface, ...(options.remote === undefined ? {} : { remote: options.remote }) }
          const current = await view()
          const read = await readThread(
            readSurface,
            current,
            {
              thread: request.thread,
              max_bytes: request.max_bytes,
              cursor: request.cursor,
              limit: request.limit,
              from_start: request.from_start,
              all_scope: request.all_scope,
            },
            UNKNOWN_CALLER,
          )
          return withReadParentage(surface.store, withStructuredTurn(readSurface, current, read, request.cursor))
        })()),
    )
  const locate = (
    request: Scoped & { readonly thread: string },
    principal: ResolvePrincipal = { kind: "script" },
  ): Promise<CoreLocateResult> =>
    guarded(async () => {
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
    guarded(async () => {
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
  return { list, read, locate, resolveThread, resolveDevice }
}
