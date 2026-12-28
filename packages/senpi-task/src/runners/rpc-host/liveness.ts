import { log } from "@oh-my-opencode/utils"

import { socketAcceptsConnection } from "./busy-host"
import { askHostWithIdentity, isRecord, type HostReply } from "./host-request"
import { probeWithEngine } from "./session-transport"
import { resolveRpcSocketTransport } from "./socket-client"

/**
 * The two questions the lifecycle asks a daemon once per pass: "are you there?" (`get_protocol_info`
 * through the engine's own `probeHost`) and "which session paths do you still hold?"
 * (`list_sessions { include_workers: true }` - worker rows are hidden by default, and every task
 * child is a worker). An unreachable daemon holds nothing, which makes the lifecycle reopen from JSONL
 * rather than attach. A listing the daemon refuses or does not answer is an ERROR, never an empty list:
 * "could not ask" must stay distinguishable from "holds nothing" (omo#9450).
 */

const LIST_REQUEST_ID = "omo-task-liveness"
const LIST_TIMEOUT_MS = 10_000
// Bounded so a wedged accept can never hold a draining host open; the socket is destroyed on connect.
const BUSY_CONNECT_TIMEOUT_MS = 500

export async function daemonReachable(socket: string, keyRoot: string | undefined): Promise<boolean> {
  // With no key root named the host cannot be proven, so it is asked nothing: only the busy check below runs.
  try {
    if (keyRoot !== undefined && (await probeWithEngine(socket, keyRoot)) !== undefined) return true
  } catch (error) {
    log("senpi-task daemon probe failed", { socket, error: String(error) })
  }
  // A daemon whose loop is blocked still completes the connect from its listen backlog: it is busy,
  // not gone, and parking its children as daemon_unavailable strands live sessions (omo#9069).
  if (await endpointAcceptsConnection(socket)) {
    log("senpi-task daemon probe unanswered but the socket accepts; treating the daemon as busy", { socket })
    return true
  }
  return false
}

/**
 * Connects to the endpoint's transport and closes without sending anything: the socket itself on POSIX, the named
 * pipe derived from `<socket>.secret` on win32. Win32 needs this as much as POSIX does: with no key root named, the
 * engine probe is skipped, and this check is the only thing that tells a live host from a gone one.
 */
async function endpointAcceptsConnection(socket: string): Promise<boolean> {
  const transport = await resolveRpcSocketTransport(socket)
  return transport !== undefined && (await socketAcceptsConnection(transport.address, BUSY_CONNECT_TIMEOUT_MS))
}

/**
 * Asked on the wire, never through the engine's `RpcClient.listSessions()`: that client sends a bare
 * `list_sessions` and drops `include_workers`, so every task child would read as gone - and a live
 * child that reads as gone is claimed by the next omo session that reconciles the store (#8932).
 */
export type LiveSessionListing = {
  readonly paths: readonly string[]
  readonly instanceId?: string
}

/**
 * Queries `list_sessions { include_workers: true }` together with the serving daemon's `instanceId`
 * on the SAME authenticated socket connection (#17632), so callers cannot observe a generation swap
 * between checking who answered and reading the live session table.
 */
export async function liveSessionListing(socket: string, keyRoot: string | undefined): Promise<LiveSessionListing> {
  // With no key root named the host cannot be proven: the listing fails, which the lifecycle reads as "could not ask".
  if (keyRoot === undefined)
    throw new Error(`no key root is named for the host on ${socket}; its sessions are not listed`)
  const answered = await askDaemonWithIdentity(
    socket,
    { id: LIST_REQUEST_ID, type: "list_sessions", include_workers: true },
    keyRoot,
  )
  if (answered === undefined) {
    log("senpi-task daemon session list failed", { socket })
    throw new Error(`list_sessions failed on ${socket}`)
  }
  const sessions = answered.data.sessions
  if (!Array.isArray(sessions)) throw new Error(`list_sessions on ${socket} answered without a session list`)
  const paths = sessions.flatMap((row: unknown) =>
    isRecord(row) && typeof row.sessionPath === "string" ? [row.sessionPath] : [],
  )
  return { paths, ...(answered.instanceId === undefined ? {} : { instanceId: answered.instanceId }) }
}

export async function liveSessionPaths(socket: string, keyRoot: string | undefined): Promise<readonly string[]> {
  return (await liveSessionListing(socket, keyRoot)).paths
}

// A refusal answers undefined, exactly like no answer: both mean "holds nothing we can see".
async function askDaemonWithIdentity(
  socket: string,
  request: HostReply,
  keyRoot: string,
): Promise<{ readonly data: HostReply; readonly instanceId?: string } | undefined> {
  const answered = await askHostWithIdentity(socket, request, LIST_TIMEOUT_MS, { keyRoot })
  if (answered?.reply.success !== true) return undefined
  return {
    data: isRecord(answered.reply.data) ? answered.reply.data : {},
    ...(answered.instanceId === undefined ? {} : { instanceId: answered.instanceId }),
  }
}
