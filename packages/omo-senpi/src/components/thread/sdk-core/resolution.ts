import { addressBook } from "../tools/internals"
import { unlessAborted } from "../../call-budget/call-deadline"
import { UNKNOWN_CALLER, type ThreadHostView, type ThreadToolSurfaceOptions } from "../tools/ports"
import type { ThreadToolFailure } from "../errors"
import { projectedCandidates } from "./candidates"
import type { ThreadCoreContext } from "./context"
import type { CoreLocateResult, CoreResolveResult, CoreResolveRequest, createReads } from "./reads"
import { resolve, type ResolvePrincipal } from "../address"
import { toThreadAddressEntries } from "../address-book"
import { fail } from "./failures"
import { unknownKeys } from "../contracts"
// The resolution calls' own logic for the SDK root (security design 4.6, revision 22; design lane ruling A), reached only
// through threads.resolve, threads.locate and devices.resolve, so it ships in the thread runtime file and the root keeps
// only its boundary (slice P1c, #15031).

type Reads = ReturnType<typeof createReads>
type CoreLocateRequest = Parameters<Reads["locate"]>[0]
/** A session caller and whether it may read a candidate's preview (the root's matrix answer). */
export type SessionResolution = {
  readonly caller: { readonly kind: "session"; readonly id: string }
  readonly reads: boolean
}

export function createResolution(context: ThreadCoreContext, reads: Reads) {
  const { options } = context
  const listRows = async (allScope?: boolean): Promise<readonly Readonly<Record<string, unknown>>[]> => {
    const rows = Reflect.get(Object(await reads.list(allScope === true ? { all_scope: true } : {})), "threads")
    return Array.isArray(rows) ? rows : []
  }
  // Ruling B: a session's refusal candidates are its own list rows for the same threads, plus a readable row's preview.
  // An unexpected failure carries no candidates (the root answers it with fixed text).
  const sessionRefusal = async (error: ThreadToolFailure, session: SessionResolution, allScope?: boolean) =>
    error.code === "internal_error" ? error : await projectedCandidates(error, session.reads, () => listRows(allScope))

  /** A session's threads.resolve: identifiers only. */
  const resolveForSession = async (request: CoreResolveRequest, session: SessionResolution) => {
    const decided = await reads.resolveThread(request, session.caller)
    if (decided.kind === "error")
      return { kind: "error", error: await sessionRefusal(decided.error, session, request.all_scope) } as const
    return { kind: "ok", thread: decided.thread, id: decided.id, device: decided.device } as const
  }

  /** A session's threads.locate: the located thread without its endpoint and session file path. */
  const locateForSession = async (request: CoreLocateRequest, session: SessionResolution, signal?: AbortSignal) => {
    const located = await reads.locate(request, session.caller, signal)
    if (located.kind === "error")
      return { kind: "error", error: await sessionRefusal(located.error, session, request.all_scope) } as const
    const { endpoint: _endpoint, session_path: _path, ...shown } = located.thread
    return { kind: "ok", thread: shown.address ?? shown.thread_id, located: shown } as const
  }

  /** A session's devices.resolve: the device id only, its refusal's device candidates reduced to id and name. */
  const resolveDeviceForSession = async (device: string, session: SessionResolution) => {
    const resolved = await reads.resolveDevice(device)
    if (resolved === undefined || resolved.kind === "ok") return resolved
    return await projectedCandidates(resolved, session.reads, () => listRows())
  }

  /**
   * A script's or a person's threads.resolve (design lane ruling A): the account listing's row for the id the one
   * resolver decided, read by that id.
   */
  const resolveAccountRow = async (request: CoreResolveRequest) => {
    const decided = await reads.resolveThread(request)
    if (decided.kind === "error") return decided
    const remote = options.remote
    if (remote === undefined) return { kind: "no_account" } as const
    const listed = await remote.client.sessions.list(decided.device === null ? undefined : { device: decided.device })
    if (listed.kind === "error") return { kind: "remote_error", failure: listed } as const
    const session = listed.value.rows.find(
      (row) =>
        (decided.device === null ? row.device.self === true : row.device.id === decided.device) &&
        (row.thread === decided.thread || (decided.id !== "" && row.durable_id === decided.id)),
    )
    if (session === undefined) return { kind: "not_listed", thread: decided.thread } as const
    return { kind: "ok", thread: decided.thread, session, device: session.device.id } as const
  }

  return { resolveForSession, locateForSession, resolveDeviceForSession, resolveAccountRow }
}

/**
 * The durable id of the engine's caller, the lookup `self` uses: the engine's `getSessionId()` IS the
 * session's durable id, so it resolves only to the address book entry with exactly that durable id.
 * A routing id (`rpc-<n>`, a per-process counter that repeats across hosts) never resolves, nor does
 * an absent or unknown identity: the caller fails closed as `caller_context_missing`.
 */
export function resolveCallerDurableId(
  options: Omit<ThreadToolSurfaceOptions, "store">,
  view: ThreadHostView,
  runtimeId: string,
): string | undefined {
  if (runtimeId.length === 0 || runtimeId === UNKNOWN_CALLER) return undefined
  return addressBook(options, view).find((entry) => entry.durable_id === runtimeId)?.durable_id
}
const LOCATE_KEYS = ["thread", "all_scope"] as const
const RESOLVE_KEYS = ["address", "all_scope", "workspace"] as const

export function addressReads(context: ThreadCoreContext) {
  const { options, surface, view } = context
  const locate = (
    request: { readonly all_scope?: boolean; readonly thread: string },
    principal: ResolvePrincipal = { kind: "script" },
    signal?: AbortSignal,
  ): Promise<CoreLocateResult> =>
    context.guard(async () => {
      const stopped = () => fail("cancelled", "The lookup was cancelled.", "Retry the lookup.")
      if (signal?.aborted) return stopped()
      const refused = unknownKeys(request, LOCATE_KEYS)
      if (refused !== undefined) return refused
      const current = signal ? (await unlessAborted(view(), signal))?.value : await view()
      if (!current || signal?.aborted) return stopped()
      const book = toThreadAddressEntries(addressBook(surface, current))
      const lookup = resolve(
        { remote: options.remote, workspace: surface.callerWorkspaceRoot(), book: () => book },
        request.thread,
        { operation: "locate", principal, scope: { all_scope: request.all_scope }, probe: true },
      )
      const resolved = signal ? (await unlessAborted(lookup, signal))?.value : await lookup
      if (!resolved || signal?.aborted) return stopped()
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
  return { locate, resolveThread, resolveDevice }
}
