import { selectEntryPage, type EntryPageRead } from "../paged-reader"
import type { JsonObject, RemoteThreadSurface } from "../remote/ports"
import { readContextTail, type EntryPagesPort } from "../remote/transcript-tail"
import type { ThreadSessionPort } from "../tools/ports"

/**
 * thread_read of a thread this device's engine holds, through the same tail reader and projector as a thread on another
 * device (#14047), so one message has one id (`<entryId>:<index>`) on every leg (#14951). Ships in the thread client
 * sidecar; `remote/lazy-ops.ts` loads it.
 */

// The tail reader keeps what it fetched per (port, device, session); this device's engine is one "device" per endpoint.
const THIS_DEVICE = "local"
const UNPAGED = /unsupported|unknown[ _](?:command|type)|Unknown command/
const ENTRY_GONE = /not_found/
const ports = new WeakMap<object, Map<string, EntryPagesPort>>()

type GetEntries = NonNullable<ThreadSessionPort["getEntries"]>

/**
 * The endpoint as the tail reader's port: one `get_entries` request per page, kept per (host, endpoint) so a later read
 * asks only for the entries after the newest one kept. An engine that does not know the command pages nothing for the
 * port's life; an entry gone from the session answers `not_found` (the tail is read again); any other failure takes the
 * whole transcript for that read only.
 */
function entryPagesOf(host: object, endpoint: string, getEntries: GetEntries): EntryPagesPort {
  const endpoints = ports.get(host) ?? new Map<string, EntryPagesPort>()
  ports.set(host, endpoints)
  const known = endpoints.get(endpoint)
  if (known !== undefined) return known
  const made: EntryPagesPort = {
    sessionCommand: async (_device, sessionId, { type: _type, sessionId: _sent, ...page }) => {
      try {
        return { kind: "ok", response: { data: (await getEntries(sessionId, page)) as JsonObject } }
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        const reason = UNPAGED.test(text) ? "unsupported" : ENTRY_GONE.test(text) ? "not_found" : "invalid_request"
        return { kind: "refused", reason }
      }
    },
  }
  endpoints.set(endpoint, made)
  return made
}

/**
 * A page of `sessionId` on this device's endpoint. `port` and `remote` are read at each call, as the control that holds
 * them does: no `get_entries` on the port, or no projector to load, answers `unsupported` (the read takes `get_messages`).
 */
export async function readLocalEntryPage(
  endpoint: {
    readonly host: object
    readonly endpoint: string
    readonly port: Pick<ThreadSessionPort, "getEntries">
    readonly remote: Pick<RemoteThreadSurface, "loadProjector"> | undefined
  },
  sessionId: string,
  read: { readonly max_bytes?: number; readonly cursor?: string; readonly after?: string },
): Promise<EntryPageRead | { readonly kind: "unsupported" }> {
  const { getEntries } = endpoint.port
  const project = await endpoint.remote?.loadProjector?.().catch(() => undefined)
  if (project === undefined || getEntries === undefined) return { kind: "unsupported" }
  const tail = await readContextTail(
    entryPagesOf(endpoint.host, endpoint.endpoint, getEntries),
    THIS_DEVICE,
    sessionId,
    project,
  )
  if (tail.kind !== "ok") return { kind: "unsupported" }
  return selectEntryPage(tail.tail, read)
}
