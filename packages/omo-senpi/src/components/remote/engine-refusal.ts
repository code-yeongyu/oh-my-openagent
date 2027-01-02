import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { engineErrorCode, engineCode, nextActionFor, remoteFailure } from "./codes"
import type { RemoteFailure } from "./types"

export const field = (frame: unknown, name: string): unknown =>
  typeof frame === "object" && frame !== null ? Reflect.get(frame, name) : undefined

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
