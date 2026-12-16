import { existsSync } from "node:fs"
import { dirname, isAbsolute } from "node:path"
import type { Socket } from "node:net"

import { answerChallenge } from "./fake-host-auth"
import type { FakeSessionTable } from "./fake-host-sessions"
import type { FakeInputAdmissions } from "./fake-input-admissions"

/**
 * The fake daemon's wire half: one JSONL line in, one response (or nothing, when a suite withholds
 * the reply) out. Every command the child session client, the close writer and the lifecycle probe
 * issue is answered here in the engine's own response envelope.
 */

export interface FakeHostCommand {
  readonly type: string
  readonly sessionId: string | undefined
  readonly payload: Readonly<Record<string, unknown>>
}

/** How the host refuses an `open_session` - `session_path_in_use`, `invalid_launch_profile`, ... */
export interface FakeHostOpenFailure {
  readonly code: string
  readonly detail?: string
  readonly data?: unknown
  /** Refuse only the opens that request this model id; every other open succeeds. */
  readonly modelId?: string
}

/**
 * How the host answers `warm` (senpi#2314): a current engine warms, a worker registry answers
 * `unsupported`, an engine from before the command refuses it (`missing_session_id`: its router
 * reads any unknown session-less command as a session command), a draining host `host_draining`.
 */
export type FakeHostWarmAnswer =
  { readonly state: "warmed" | "already_warm" | "unsupported" } | { readonly refuse: string }

export interface FakeHostWirePorts {
  readonly admissions: FakeInputAdmissions
  readonly table: FakeSessionTable
  readonly warm: FakeHostWarmAnswer
  /** Read per line so a handoff's rotated instance answers the very next probe. */
  readonly identity: () => Readonly<Record<string, unknown>>
  readonly openFailure: () => FakeHostOpenFailure | undefined
  /** Mirror the engine: opening at a path whose directory does not exist fails with ENOENT. */
  readonly enforceSessionDir: boolean
  readonly withheld: ReadonlySet<string>
  /** Commands whose reply is queued until the test releases it; the command itself is recorded at once. */
  readonly held?: Map<string, Array<() => void>>
  /** Commands the host refuses, with the error it answers. */
  readonly failed: ReadonlyMap<string, string>
  readonly record: (command: FakeHostCommand) => void
}

export function writeFrame(socket: Socket, payload: unknown): void {
  socket.write(`${JSON.stringify(answerChallenge(socket, payload))}\n`)
}

export function handleWireLine(ports: FakeHostWirePorts, socket: Socket, line: string, replay = false): void {
  const parsed: unknown = JSON.parse(line)
  if (typeof parsed !== "object" || parsed === null) return
  const payload: Readonly<Record<string, unknown>> = { ...parsed }
  const type = typeof payload.type === "string" ? payload.type : "unknown"
  const routingId = typeof payload.sessionId === "string" ? payload.sessionId : undefined
  if (!replay) ports.record({ type, sessionId: routingId, payload })
  const held = replay ? undefined : ports.held?.get(type)
  if (held !== undefined) {
    held.push(() => handleWireLine(ports, socket, line, true))
    return
  }
  if (["prompt", "steer", "follow_up"].includes(type) && typeof payload.clientMessageId === "string") {
    const session = ports.table.view().find((candidate) => candidate.routingId === routingId)
    const answer = ports.admissions.admit(session?.sessionPath ?? "", payload)
    if (answer === "conflict") {
      if (ports.withheld.has(type)) return
      return writeFrame(socket, {
        type: "response",
        id: payload.id,
        command: type,
        success: false,
        error: "client_message_id_conflict: different payload",
        errorCode: "client_message_id_conflict",
      })
    }
    if (!answer.replayed && routingId !== undefined && typeof payload.message === "string") {
      ports.table.appendTranscript(routingId, { role: "user", content: payload.message })
      if (type === "prompt") ports.table.setStreaming(routingId, true)
    }
    if (ports.withheld.has(type)) return
    const failure = ports.failed.get(type)
    if (failure !== undefined)
      return writeFrame(socket, { type: "response", id: payload.id, command: type, success: false, error: failure })
    return writeFrame(socket, {
      type: "response",
      id: payload.id,
      command: type,
      success: true,
      data: { disposition: answer.disposition, replayed: answer.replayed },
    })
  }
  if (ports.withheld.has(type)) return
  const failure = ports.failed.get(type)
  if (failure !== undefined) {
    return writeFrame(socket, { type: "response", id: payload.id, command: type, success: false, error: failure })
  }
  const ok = (data: unknown): void =>
    writeFrame(socket, { type: "response", id: payload.id, command: type, success: true, data })
  switch (type) {
    case "get_protocol_info":
      return ok(ports.identity())
    case "open_session":
      return openSession(ports, socket, payload)
    case "list_sessions":
      return ok({ sessions: ports.table.rows(payload.include_workers === true) })
    case "close_session": {
      ports.table.close(routingId ?? "")
      ok({})
      return writeFrame(socket, { type: "session_closed", sessionId: routingId, reason: "client_close" })
    }
    case "prompt":
      if (routingId !== undefined && typeof payload.message === "string") {
        ports.table.appendTranscript(routingId, { role: "user", content: payload.message })
        ports.table.setStreaming(routingId, true)
      }
      return ok({})
    case "get_state": {
      const model = routingId === undefined ? undefined : openedModels.get(ports)?.get(routingId)
      const lifecycle = routingId === undefined ? undefined : ports.table.lifecycle(routingId)
      return ok({
        sessionId: `durable-${payload.sessionId}`,
        isStreaming: routingId !== undefined && ports.table.isStreaming(routingId),
        ...(model === undefined ? {} : { model }),
        ...(lifecycle === undefined ? {} : { lifecycle }),
      })
    }
    case "set_session_context": {
      const patch =
        typeof payload.patch === "object" && payload.patch !== null
          ? Object.fromEntries(Object.entries(payload.patch))
          : {}
      if (ports.table.patchContext(socket, routingId ?? "", patch)) return ok({})
      return writeFrame(socket, {
        type: "response",
        id: payload.id,
        command: type,
        success: false,
        error: "session_not_attached",
        errorCode: "session_not_attached",
      })
    }
    case "get_entries":
      return ok({ entries: [], leafId: null })
    case "get_available_models":
      return ok({ models: [] })
    case "switch_session":
      return ok({ cancelled: false })
    case "warm":
      return "refuse" in ports.warm
        ? writeFrame(socket, {
            type: "response",
            id: payload.id,
            command: type,
            success: false,
            error: ports.warm.refuse,
          })
        : ok({ state: ports.warm.state })
    case "extension_ui_response":
    case "extension_ui_progress":
      return
    default:
      return ok({})
  }
}

function openSession(ports: FakeHostWirePorts, socket: Socket, payload: Readonly<Record<string, unknown>>): void {
  const configured = ports.openFailure()
  if (configured !== undefined && (configured.modelId === undefined || configured.modelId === payload.modelId)) {
    return refuse(socket, payload, configured)
  }
  const sessionPath = typeof payload.sessionPath === "string" ? payload.sessionPath : "unnamed-session"
  if (ports.enforceSessionDir && isAbsolute(sessionPath) && !existsSync(dirname(sessionPath))) {
    // The real host lstat()s the session directory before it opens the JSONL; the client owns that
    // directory, so a path nobody created is refused exactly as the engine refuses it.
    return refuse(socket, payload, {
      code: "open_failed",
      detail: `ENOENT: no such file or directory, lstat '${dirname(sessionPath)}'`,
    })
  }
  const opened = ports.table.open(socket, sessionPath, payload)
  if (opened.kind === "held") {
    return refuse(socket, payload, {
      code: "session_path_in_use",
      detail: `held by ${opened.hold.owner}`,
      data: { owner: opened.hold.owner, retry_after_ms: opened.hold.retryAfterMs },
    })
  }
  rememberOpenedModel(ports, opened.routingId, payload)
  writeFrame(socket, {
    type: "response",
    id: payload.id,
    command: "open_session",
    success: true,
    sessionId: opened.routingId,
    data: {
      sessionId: opened.routingId,
      state: { sessionId: `durable-${opened.routingId}` },
      attached: opened.attached,
    },
  })
}

// The real host's get_state reports the session's model (senpi buildRpcSessionState: `model: session.model`), which an
// open with provider and modelId sets; a re-joined session keeps the model it already runs.
const openedModels = new WeakMap<FakeHostWirePorts, Map<string, { readonly provider: string; readonly id: string }>>()

function rememberOpenedModel(
  ports: FakeHostWirePorts,
  routingId: string,
  payload: Readonly<Record<string, unknown>>,
): void {
  const models = openedModels.get(ports) ?? new Map<string, { readonly provider: string; readonly id: string }>()
  openedModels.set(ports, models)
  if (models.has(routingId)) return
  if (typeof payload.provider === "string" && typeof payload.modelId === "string") {
    models.set(routingId, { provider: payload.provider, id: payload.modelId })
  }
}

function refuse(socket: Socket, payload: Readonly<Record<string, unknown>>, failure: FakeHostOpenFailure): void {
  writeFrame(socket, {
    type: "response",
    id: payload.id,
    command: "open_session",
    success: false,
    error: `${failure.code}${failure.detail === undefined ? "" : `: ${failure.detail}`}`,
    errorCode: failure.code,
    ...(failure.data === undefined ? {} : { errorData: failure.data }),
  })
}
