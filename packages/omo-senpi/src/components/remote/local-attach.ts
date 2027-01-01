import { randomUUID } from "node:crypto"
import type { Socket } from "node:net"
import {
  type AttachEnd,
  type CommandResult,
  LocalApiError,
  type RemoteAttach,
  type RemoteAttachEvent,
} from "@oh-my-opencode/device-service-core/device-service"
import { openRpcSocketStream, type RpcObject, RpcStreamError } from "@oh-my-opencode/senpi-task/rpc-socket-client"
import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import { resolveThreadSocket } from "../thread/live-surface-paths"
import { engineErrorCode, LEAVING_ENGINE, LocalEngineUnavailable } from "./codes"
import { DEADLINES } from "./deadlines"
import type { JsonObject, SnapshotBody } from "./types"

// A session on THIS device, attached through its owning engine endpoint (#13414 local watch). The device service
// cannot attach a device to itself (session.attach answers peer_not_found), so follow, wait and attach reach this
// device's own sessions here, as a device-service-shaped RemoteAttach: the same snapshot, records (with the engine's
// clientMessageId stamps), dialogs as frames, command and read. It opens a socket, so it stays out of omo remote's
// local-only graph (#13440): a caller outside it injects `createLocalAttach(...)` as RemoteClientDeps.localAttach.

export type LocalAttachOptions = {
  /** The owning endpoint; the thread client's own (`resolveThreadSocket`) by default. */
  readonly socket?: string
  /** Where the endpoint's key records live (`<keyRoot>/rpc/keys`); the agent dir by default, as the thread client. */
  readonly keyRoot?: string | (() => string)
  readonly connect?: (address: string) => Socket
}
export type LocalAttachTarget = { readonly device: string; readonly session: string; readonly durableId: string }

const REQUEST_TIMEOUT_MS = 30_000
const READ_TAIL = 50

/**
 * A failure reaching this device's engine, as the engine's own: nothing serves the endpoint (no socket there, or a stale
 * one its engine left behind), or anything else that stops this client using it (another connect error such as EACCES,
 * the endpoint's RpcIdentityError). Never the device service's. The local API errors this file raises already say what
 * failed, and a handshake request that timed out or lost its connection fails as any request does (`request_timeout`,
 * `closed`).
 */
function engineFailure(error: unknown): unknown {
  if (error instanceof LocalApiError) return error
  if (error instanceof RpcStreamError)
    return error.code === "not_running"
      ? new LocalEngineUnavailable("not_running", error.message)
      : requestFailure(error)
  return new LocalEngineUnavailable("unreachable", error instanceof Error ? error.message : String(error))
}

/** The shared stream's refusals of a request, as the local API errors the client already maps. */
function requestFailure(error: unknown): unknown {
  if (!(error instanceof RpcStreamError)) return error
  if (error.code === "request_timeout") return new LocalApiError("request_timeout", error.message)
  return new LocalApiError("closed", "the operator endpoint closed")
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined)

// Every reply is a parsed JSON line, so it is a JsonObject; the RPC host auth reads it as its own RpcObject.
type Connection = {
  readonly request: (command: RpcObject, timeoutMs?: number) => Promise<JsonObject>
  readonly close: () => void
}

/**
 * One authenticated connection to the endpoint over senpi-task's shared host stream: correlated requests; every other
 * line goes to `onLine`, its close to `onClose`.
 */
async function connectEndpoint(
  endpoint: string,
  keyRoot: string | (() => string),
  connect: ((address: string) => Socket) | undefined,
  onLine: (line: JsonObject) => void,
  onClose: () => void,
): Promise<Connection> {
  const stream = await openRpcSocketStream(endpoint, {
    keyRoot,
    onFrame: (frame) => {
      if (isObject(frame)) onLine(frame)
    },
    onClose,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    ...(connect === undefined ? {} : { connect }),
  }).catch((error: unknown) => {
    throw engineFailure(error)
  })
  return {
    request: (command, timeoutMs) =>
      stream.request(command, timeoutMs).then(
        (reply) => (isObject(reply) ? reply : {}),
        (error: unknown) => {
          throw requestFailure(error)
        },
      ),
    close: stream.close,
  }
}

// The engine's refusals of the caller's own arguments (get-entries-command.js: an unknown `before` is not_found, a page
// size below one invalid_argument). The device service refuses a read's page invalid_request, so both answer alike.
const ARGUMENT_REFUSALS: ReadonlySet<string> = new Set(["not_found", "invalid_argument"])

/** A reply's data, or the engine's refusal as the local API error the client already maps. */
function dataOf(reply: JsonObject, what: string): JsonObject {
  if (reply["success"] === true) return isObject(reply["data"]) ? reply["data"] : {}
  const code = text(reply["errorCode"]) ?? text(reply["error"]) ?? "refused"
  const reason = engineErrorCode(reply["errorCode"]) ?? `${what} was refused`
  if (code === "unknown_session" || code === "session_identity_mismatch")
    throw new LocalApiError("session_not_found", reason)
  const cause = isObject(reply["errorData"]) ? reply["errorData"]["reason"] : undefined
  const leaving = LEAVING_ENGINE.find((known) => known === code || known === cause)
  if (leaving !== undefined) throw new LocalApiError("closed", leaving)
  throw new LocalApiError(ARGUMENT_REFUSALS.has(code) ? "invalid_request" : "unsupported", reason)
}

/** get_snapshot's answer (or an older engine's get_state) as the device service's snapshot body. */
function snapshotOf(data: JsonObject): SnapshotBody {
  const entries = Array.isArray(data["entries"]) ? data["entries"] : []
  const idOf = (entry: unknown): string | null => (isObject(entry) ? (text(entry["id"]) ?? null) : null)
  return {
    attach_id: 1,
    cursor: { marker_id: text(data["markerId"]) ?? "local", last_entry_id: idOf(entries.at(-1)) },
    state: isObject(data["state"]) ? data["state"] : data,
    entries,
    history_truncated: data["history_truncated"] === true,
    oldest_entry_id: idOf(entries[0]),
  }
}

/** Attaches to one session on this device through its owning engine endpoint; see the file header. */
export function createLocalAttach(
  options: LocalAttachOptions = {},
): (target: LocalAttachTarget) => Promise<RemoteAttach> {
  const keyRoot =
    options.keyRoot ?? (() => process.env["SENPI_RPC_KEY_ROOT"]?.trim() || resolveAgentHome({ env: process.env }))
  return async (target) => {
    const endpoint = options.socket ?? resolveThreadSocket()
    const listeners = new Set<(event: RemoteAttachEvent) => void>()
    const frames = new Set<(frame: JsonObject) => void>()
    const history: RemoteAttachEvent[] = []
    const early: JsonObject[] = []
    const ended = Promise.withResolvers<AttachEnd>()
    let routing: string | undefined
    let snapshotted = false
    let end: AttachEnd | undefined
    let failure: unknown
    let active: Connection | undefined
    const finish = (reason: AttachEnd): void => {
      if (end !== undefined) return
      end = reason
      listeners.clear()
      frames.clear()
      active?.close()
      ended.resolve(reason)
    }
    const deliver = (event: RemoteAttachEvent): void => {
      history.push(event)
      for (const listener of [...listeners]) {
        try {
          listener(event)
        } catch (error) {
          failure = error
          return finish("listener_failed")
        }
      }
    }
    const records = (lines: readonly JsonObject[]): void => {
      if (lines.length > 0) deliver({ kind: "records", attach_id: 1, records: lines })
    }
    // Only this session's lines: the host also broadcasts other sessions' lifecycle records on the connection.
    const onLine = (line: JsonObject): void => {
      if (end !== undefined || routing === undefined || line["sessionId"] !== routing) return
      const type = line["type"]
      // The mirrored subscription is only the snapshot border: status records stay off the attach stream.
      if (type === "session_status") return
      if (type === "session_closed") return finish("session_closed")
      if (type === "session_released") return finish("peer_detached")
      if (type === "extension_ui_request") {
        for (const listener of [...frames]) listener(line)
        return
      }
      const id = text(line["id"])
      const record: JsonObject =
        type === "question_resolved" && id !== undefined
          ? {
              type: "ui_request_settled",
              uiRequestId: id,
              disposition: line["outcome"] === "answered" ? "answered" : "cancelled",
            }
          : line
      if (snapshotted) records([record])
      else early.push(record)
    }
    const connection = await connectEndpoint(endpoint, keyRoot, options.connect, onLine, () => finish("closed"))
    active = connection
    const snapshot = await (async () => {
      const listed = dataOf(
        await connection.request({ type: "list_sessions", include_workers: true, observe: true }),
        "list_sessions",
      )["sessions"]
      const row = (Array.isArray(listed) ? listed : []).find(
        (session) => isObject(session) && session["durableSessionId"] === target.durableId,
      )
      routing = isObject(row) ? text(row["sessionId"]) : undefined
      if (routing === undefined)
        throw new LocalApiError("session_not_found", `no session ${target.durableId} on this device's engine`)
      dataOf(
        await connection.request({ type: "attach_session", sessionId: routing, durableSessionId: target.durableId }),
        "attach_session",
      )
      // The engine writes snapshot_marker only for a connection that subscribed with mirror. Subscribe
      // before the snapshot so records it already holds can be dropped and later ones kept. An older
      // engine without subscribe_sessions still takes the snapshot; any other refusal fails the attach.
      const subscribed = await connection.request({
        type: "subscribe_sessions",
        sessions: { ids: [routing] },
        include_workers: true,
        mirror: ["snapshot_marker"],
        observe: true,
      })
      if (subscribed["success"] !== true) {
        const code = text(subscribed["errorCode"]) ?? text(subscribed["error"])
        if (code !== "unknown_command") dataOf(subscribed, "subscribe_sessions")
      }
      const reply = await connection.request({ type: "get_snapshot", sessionId: routing, observe: true })
      return snapshotOf(
        reply["success"] === true
          ? dataOf(reply, "get_snapshot")
          : dataOf(await connection.request({ type: "get_state", sessionId: routing }), "get_state"),
      )
    })().catch((error: unknown) => {
      connection.close()
      throw error
    })
    // The records written after the snapshot's marker (all of them on an engine without get_snapshot) follow it, in order.
    deliver({ kind: "snapshot", snapshot })
    snapshotted = true
    // The engine writes a snapshot's marker, by the id its answer carries, before what the snapshot does not hold yet
    // (get-snapshot.js); it writes none to a connection that did not subscribe. Any other marker belongs to a snapshot
    // the client asked for itself (`command`) and goes on as a record.
    const own = early.findIndex(
      (line) => line["type"] === "snapshot_marker" && line["markerId"] === snapshot.cursor.marker_id,
    )
    records(early.splice(0).slice(own + 1))
    const session = (): string => routing ?? target.session
    // Once the attach ended its socket is ended or gone, and close already failed what was pending: a request written
    // now would wait out REQUEST_TIMEOUT_MS. read and command refuse it alike. A session the engine ended (closed, or
    // released off this engine) is refused as the engine refuses a session it no longer has (unknown_session).
    const live = (): void => {
      if (end === "session_closed" || end === "peer_detached")
        throw new LocalApiError("session_not_found", `the engine ended session ${target.durableId} (${end})`)
      if (end !== undefined) throw new LocalApiError("closed", "the attach has ended")
    }
    return {
      device: target.device,
      sessionId: target.session,
      handle: `local:${session()}`,
      snapshot: Promise.resolve(snapshot),
      detached: ended.promise,
      onEvent: (listener) => {
        for (const event of history) listener(event)
        if (end === undefined) listeners.add(listener)
        return () => listeners.delete(listener)
      },
      // The engine pages the history itself (`{before, tail}`, newest first; an unknown `before` is refused), so a page
      // never carries the whole history.
      read: async (page = {}) => {
        live()
        const data = dataOf(
          await connection.request(
            {
              type: "get_entries",
              sessionId: session(),
              tail: page.tail ?? READ_TAIL,
              ...(page.before === undefined ? {} : { before: page.before }),
            },
            page.waitMs,
          ),
          "get_entries",
        )
        const entries = (Array.isArray(data["entries"]) ? data["entries"] : []).filter(isObject)
        return {
          entries: entries.map((entry) => ({ entry_id: text(entry["id"]) ?? "", entry })),
          next_before: text(data["next_before"]) ?? null,
        }
      },
      // The engine answers a prompt only after it shortened a long conversation, so a command waits as on the relay leg.
      command: async (rpc, options): Promise<CommandResult> => {
        live()
        const response = await connection.request({ ...rpc, sessionId: session() }, options?.waitMs ?? DEADLINES.drive)
        return {
          outcome: {
            type: "event",
            kind: "session.command_state",
            command_id: randomUUID(),
            state: "engine_applied",
            retryable: false,
          },
          response,
        }
      },
      onFrame: (listener) => {
        frames.add(listener)
        return () => frames.delete(listener)
      },
      // A local connection has no delegated channel to lose: its end is `detached`.
      onChannelLoss: () => () => undefined,
      detach: async () => {
        if (end === undefined)
          await connection.request({ type: "release_attachment", sessionId: session() }).catch(() => undefined)
        finish("detached")
      },
      failure: () => failure,
    }
  }
}
