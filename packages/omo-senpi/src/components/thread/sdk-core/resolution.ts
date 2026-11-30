import type { ThreadToolFailure } from "../errors"
import { projectedCandidates } from "./candidates"
import type { ThreadCoreContext } from "./context"
import type { CoreResolveRequest, createReads } from "./reads"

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
  const locateForSession = async (request: CoreLocateRequest, session: SessionResolution) => {
    const located = await reads.locate(request, session.caller)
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
