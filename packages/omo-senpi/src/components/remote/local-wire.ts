import { createConnection, type Socket } from "node:net"

import { createJsonlLines } from "@oh-my-opencode/senpi-task/rpc-socket-client"

import type { ThreadSocketConnect } from "../thread/live-surface-wire"
import { isHostTimeout, isIdentityRefusal } from "../thread/tools/session-error"
import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { engineErrorCode, engineCode, nextActionFor, remoteFailure } from "./codes"
import type { RemoteFailure } from "./types"

/**
 * What the wire saw of one call on this device's operator endpoint: whether a frame of the watched (changing) types
 * was written, and the engine's first answer to one. A failure is judged by this, never by an error's wording.
 */
export type WireProbe = {
  sent: boolean
  answer?: { readonly success: boolean; readonly error: string; readonly data?: unknown }
  /** The engine's first refusal of any frame naming a session (a read included): it maps, never "unreachable". */
  refused?: string
}

const framesOf = (text: string): unknown[] =>
  text.split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
const field = (frame: unknown, name: string): unknown =>
  typeof frame === "object" && frame !== null ? Reflect.get(frame, name) : undefined

/** Every socket of the call records the frames of `watched` types it writes and the engine's answer to them. */
export const probing =
  (probe: WireProbe, watched: ReadonlySet<string>): ThreadSocketConnect =>
  (path): Socket => {
    const socket = createConnection(path)
    const ids = new Set<unknown>()
    const sessionFrames = new Set<unknown>()
    socket.write = new Proxy(socket.write, {
      apply: (write, self, args: unknown[]) => {
        const [chunk] = args
        if (typeof chunk === "string")
          for (const frame of framesOf(chunk)) {
            const type = field(frame, "type")
            if (field(frame, "sessionId") !== undefined) sessionFrames.add(field(frame, "id"))
            if (typeof type === "string" && watched.has(type)) {
              probe.sent = true
              ids.add(field(frame, "id"))
            }
          }
        return Reflect.apply(write, self, args)
      },
    })
    const lines = createJsonlLines()
    socket.on("data", (chunk: Buffer) => {
      for (const frame of lines(chunk).flatMap(framesOf)) {
        const error = field(frame, "errorCode") ?? field(frame, "error")
        const text = typeof error === "string" ? error : ""
        const success = field(frame, "success") === true
        if (probe.answer === undefined && ids.has(field(frame, "id")))
          probe.answer = { success, error: text, data: field(frame, "errorData") }
        if (probe.refused === undefined && !success && sessionFrames.has(field(frame, "id"))) probe.refused = text
      }
    })
    return socket
  }

// The engine's words for a session it does not hold.
const NO_SESSION: ReadonlySet<string> = new Set(["unknown_session", "session_not_found", "session_not_attached"])

/** No code of the engine comes near it. */
const CODE_LENGTH = 64
const DIAGNOSTIC_LENGTH = 512
const MISSING_METHOD = new Set(["unknown_type", "method_unclassified", "unsupported"])

/**
 * The engine's refusal of a frame, mapped as on the relay leg: its code comes first or after `open_failed:`
 * (`open_failed: model_unavailable: ...`), and the first part the shared engine mapping knows decides it. Its
 * `errorData` tells what to do about it. Its reason and action go on as the engine names them when they have the form of a
 * code; a newer engine may send ones this client does not know. Anything with spaces, paths or capitals stays here.
 */
export function engineRefusal(text: string, self: string, data?: unknown): RemoteFailure {
  const [why, act] = [field(data, "reason"), field(data, "action")].map((value) =>
    typeof value === "string" && value.length <= CODE_LENGTH ? engineErrorCode(value) : undefined,
  )
  const told = {
    ...(why === undefined ? {} : { engine_reason: why }),
    ...(act === undefined ? {} : { engine_action: act }),
  }
  const parts = text.split(/:\s*/)
  const knownCode =
    parts.find(
      (part) =>
        part !== "open_failed" &&
        (MISSING_METHOD.has(part) || NO_SESSION.has(part) || engineCode(part).details?.["engine_code"] === undefined),
    ) ?? (parts[0] && parts[0].length <= CODE_LENGTH ? engineErrorCode(parts[0]) : undefined)
  if (!knownCode || knownCode === "open_failed")
    return remoteFailure("internal_error", "The engine refused the request.", nextActionFor("internal_error"), {
      details: {
        ...told,
        device: self,
        reason: "open_failed",
        engine_error: escapeForDisplay(text.slice(0, DIAGNOSTIC_LENGTH)).slice(0, DIAGNOSTIC_LENGTH),
      },
    })
  if (parts.some((part) => NO_SESSION.has(part)))
    return remoteFailure(
      "not_found",
      `Device ${self} holds no session by that handle.`,
      "Call sessions.list or sessions.resolve for the session's current handle.",
      { details: { ...told, kind: "session", device: self, reason: knownCode } },
    )
  const mapped = engineCode(knownCode)
  return remoteFailure(
    mapped.code,
    `The engine refused it (${knownCode}).`,
    nextActionFor(mapped.code === "unsupported" && !MISSING_METHOD.has(knownCode) ? "internal_error" : mapped.code),
    {
      details: { ...told, ...mapped.details, device: self, reason: knownCode },
    },
  )
}

function transportReason(error: unknown) {
  if (isIdentityRefusal(error)) return "identity_unproven"
  if (isHostTimeout(error)) return "timeout"
  if (error instanceof Error && error.message.startsWith("device_unavailable:")) return "not_running"
  switch (field(error, "code")) {
    case "ECONNREFUSED":
    case "ENOENT":
      return "not_running"
    case "EPERM":
    case "EACCES":
      return "permission_denied"
    case "ETIMEDOUT":
    case "request_timeout":
      return "timeout"
    default:
      return "unreachable"
  }
}

/**
 * A call on this device's operator endpoint that threw, judged by its probe: an engine refusal maps as on the relay
 * leg; nothing changing written is device_unavailable (nothing ran); a changing frame written with no answer, or answered
 * and then lost, may have run, so it is unconfirmed and uncertain.
 */
export function wireFailure(probe: WireProbe, self: string, what: string, error?: unknown): RemoteFailure {
  const reason = probe.sent ? "no_reply" : transportReason(error)
  if (probe.answer?.success === false) return engineRefusal(probe.answer.error, self, probe.answer.data)
  if (probe.refused !== undefined) return engineRefusal(probe.refused, self)
  if (!probe.sent)
    return remoteFailure(
      "device_unavailable",
      `This device's omo host could not be reached, so nothing ran there.`,
      "Start omo on this device, then retry.",
      { details: { device: self, reason } },
    )
  return remoteFailure(
    "unconfirmed",
    `This device's omo host ${probe.answer === undefined ? "did not answer" : "answered but the reply was lost"}. It may have ${what}.`,
    "Call sessions.list or sessions.resolve for this device before trying again.",
    { uncertain: true, details: { device: self, reason, phase: probe.answer === undefined ? "send" : "read_back" } },
  )
}
