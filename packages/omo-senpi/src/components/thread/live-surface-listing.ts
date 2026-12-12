import { resolve } from "node:path"
import { readDiskSessionAsync, type AddressBookHost, type DiskSession } from "./address-book"
import { acceptedControls, LEGACY_TUI_COMMANDS } from "./endpoint-controls"
import { claimedSessionPaths } from "./endpoint-registry"
import { engineVersionOf, HostGone, type SurfaceDialer } from "./live-surface-dial"
import type { KnownEndpoint } from "./live-surface-enumeration"
import { dataRecord, OBSERVE, record, TUI_REQUEST_TIMEOUT_MS } from "./live-surface-wire"
import type { ThreadHostSession } from "./tools"
import type { ThreadHostView, ThreadHostViewRequest } from "./tools/ports"
import { engineEvidence } from "./tools/row-liveness"
import { isIdentityRefusal } from "./tools/session-error"

/** Budget for one endpoint's `list_sessions` while enumerating: one hung shard must not stall every call. */
export const ENDPOINT_LIST_TIMEOUT_MS = 10_000
/**
 * A host's thread listing: an observation that also asks for worker rows. The engine hides workers by default, and every
 * task child is a worker, so a listing without `include_workers` left a running child unlisted and every address of it
 * `not_found` (#16026), while the device service's listing of the same host shows it.
 */
const LIST_HOST_SESSIONS = { ...OBSERVE, include_workers: true } as const

export type EndpointListing = {
  readonly host: AddressBookHost
  readonly sessions: readonly ThreadHostSession[]
  readonly disk: readonly DiskSession[]
  readonly failure?: unknown
}

function isConnectRefusal(error: unknown): boolean {
  const code = record(error) ? error.code : undefined
  return code === "ENOENT" || code === "ECONNREFUSED"
}

export function createEndpointLister(
  { legacy, platform, exists, tuiVersions, learnTuiCommands, callFrame }: SurfaceDialer,
  endpoints: () => Promise<readonly KnownEndpoint[]>,
) {
  // Session files each endpoint listed on its last answer: a host that stopped cleanly released its
  // claims, and this is then the only record of which threads it held.
  const lastListed = new Map<string, readonly string[]>()

  const degraded = async (
    endpoint: KnownEndpoint,
    error: unknown,
    reason: "live_unresponsive" | "dead" | "identity_unproven" | null,
  ): Promise<EndpointListing> => {
    // One file at a time for this endpoint, off the event loop: a host that died holding many claims costs time, not file
    // descriptors. listView lists endpoints concurrently, so open files are bounded by the endpoint count (#13579, #13584).
    const known = new Set(endpoint.paths)
    for (const dir of endpoint.claimDirs) for (const path of await claimedSessionPaths(dir)) known.add(path)
    for (const path of lastListed.get(endpoint.socket) ?? []) known.add(path)
    const disk: DiskSession[] = []
    for (const path of known) {
      const session = await readDiskSessionAsync(path, endpoint.socket)
      if (session !== null) disk.push(session)
    }
    return {
      host: {
        socket: endpoint.socket,
        // An identity refusal is kept whole: its fixed session sentence, not its message, is what a session is told.
        error: reason === "identity_unproven" ? error : error instanceof Error ? error.message : String(error),
        endpoint_kind: endpoint.kind,
        alive: false,
        reason,
        legacy: endpoint.socket === legacy,
      },
      sessions: [],
      disk,
      failure: error,
    }
  }

  const listEndpoint = async (endpoint: KnownEndpoint): Promise<EndpointListing> => {
    const tui = endpoint.kind === "tui"
    // The engine already probed a terminal under its 1.5 s budget and found it not answering: a
    // suspended or remote terminal is reported, never dialed again, reaped or reopened elsewhere.
    if (tui && endpoint.verdict.alive === false)
      return degraded(
        endpoint,
        new Error(endpoint.verdict.reason ?? "live_unresponsive"),
        endpoint.verdict.reason ?? "live_unresponsive",
      )
    try {
      // An rpc_host connection opens with get_protocol_info: this listing's own answer names the engine, at no extra call.
      let hostVersion: string | undefined
      let rowHold = false
      const [listed, commands] = await Promise.all([
        callFrame(
          endpoint.socket,
          "list_sessions",
          tui ? {} : LIST_HOST_SESSIONS,
          tui ? TUI_REQUEST_TIMEOUT_MS : ENDPOINT_LIST_TIMEOUT_MS,
          undefined,
          undefined,
          undefined,
          (protocol) => {
            hostVersion = engineVersionOf(protocol)
            rowHold = Array.isArray(protocol.capabilities) && protocol.capabilities.includes("session_row_hold")
          },
        ),
        tui ? learnTuiCommands(endpoint.socket).catch(() => LEGACY_TUI_COMMANDS) : Promise.resolve(undefined),
      ])
      const { sessions } = dataRecord(listed, "list_sessions") as { sessions: ThreadHostSession[] }
      const version = tui ? tuiVersions.get(resolve(endpoint.socket)) : hostVersion
      const controls = acceptedControls(endpoint.kind, commands)
      const tagged = sessions.map((session) => ({
        ...session,
        row_evidence: engineEvidence(rowHold, session, Reflect.get(session, "hold")).row_evidence,
        socket: endpoint.socket,
        endpoint_kind: endpoint.kind,
        controls,
        ...(version === undefined ? {} : { engine_version: version }),
        ...(tui && session.durableSessionId === undefined ? { durableSessionId: session.sessionId } : {}),
      }))
      lastListed.set(
        endpoint.socket,
        tagged.flatMap((session) => (typeof session.sessionPath === "string" ? [session.sessionPath] : [])),
      )
      return {
        host: {
          socket: endpoint.socket,
          list_sessions: { sessions: tagged },
          endpoint_kind: endpoint.kind,
          alive: true,
          reason: null,
          legacy: endpoint.socket === legacy,
        },
        sessions: tagged,
        disk: [],
      }
    } catch (error) {
      // A terminal or a host removes its socket when it exits, so an endpoint whose socket is gone has ended: it holds
      // nothing (`dead`), never a host that did not answer. A host keeps its `host_unavailable:<socket>` error, which is
      // the answer when nothing answers at all. A Windows pipe is no file, so only a terminal is judged by it there.
      if ((tui || platform !== "win32") && !exists(endpoint.socket))
        return degraded(endpoint, tui ? new Error("dead") : error, "dead")
      // A host that is gone and is judged by its dial instead (its Windows pipe record is gone, or nobody serves its
      // pipe or socket file) holds nothing either: it keeps the same `host_unavailable:<socket>` answer, never the
      // dialed address, and is `dead` unless the host's own verdict says otherwise.
      if (!tui && (isConnectRefusal(error) || error instanceof HostGone))
        return degraded(endpoint, new Error(`host_unavailable:${endpoint.socket}`), endpoint.verdict.reason ?? "dead")
      if (isIdentityRefusal(error)) return degraded(endpoint, error, "identity_unproven")
      const timedOut = error instanceof Error && error.message === "thread RPC request timed out"
      return degraded(
        endpoint,
        error,
        endpoint.verdict.reason ?? (timedOut ? "live_unresponsive" : isConnectRefusal(error) ? "dead" : null),
      )
    }
  }

  const listView = async (request: ThreadHostViewRequest = {}): Promise<ThreadHostView> => {
    const found = await endpoints()
    const listed = await Promise.all(found.map((endpoint) => listEndpoint(endpoint)))
    for (const socket of [...lastListed.keys()])
      if (!found.some((endpoint) => endpoint.socket === socket)) lastListed.delete(socket)
    // Nothing answered: the same failure a single-endpoint client has always raised, legacy first -
    // unless the caller takes nothing live as the offline case (a send), which reads the disk instead.
    // A host refused for its identity is there and holds threads, so its refusal is that failure, never the legacy socket's
    // absence (omo#15357: a shard-only agent dir under a key root without the host's record).
    if (request.offline !== true && listed.every((endpoint) => endpoint.failure !== undefined))
      throw (listed.find((endpoint) => endpoint.host.reason === "identity_unproven") ?? listed[0])?.failure
    return {
      sessions: listed.flatMap((endpoint) => endpoint.sessions),
      hosts: listed.map((endpoint) => endpoint.host),
      disk: listed.flatMap((endpoint) => endpoint.disk),
    }
  }

  return { listEndpoint, listView }
}
