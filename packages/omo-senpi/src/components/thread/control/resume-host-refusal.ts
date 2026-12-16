import {
  currentThreadCode,
  refusalRetryAfter,
  RpcHostRefusalError,
  RpcIdentityError,
  type RpcObject,
} from "@oh-my-opencode/senpi-task/rpc-socket-client"
import { threadToolFailure } from "../errors"
import type { ResumeAnswer } from "./resume-types"

/**
 * The refusals a host's supervisor answers itself instead of passing the request to its engine (senpi
 * `host-admission.ts`, `host-refusal.ts`): the engine never saw the request, so a resume refused with one changed nothing.
 * The draining or unserved host's wire code is recognised through `currentThreadCode`, which answers it as
 * `device_unavailable` (#16510), so this component never names the retired code.
 */
const HOST_STATE_CODES: ReadonlySet<string> = new Set([
  "host_stopping",
  "host_unresponsive",
  "host_overloaded",
  "host_busy",
])

function isHostState(code: string): boolean {
  return HOST_STATE_CODES.has(code) || currentThreadCode(code) === "device_unavailable"
}

const LIFECYCLE_CODES: Readonly<Record<string, string>> = {
  stopping: "host_stopping",
  unresponsive: "host_unresponsive",
}

const NEXT_ACTION: Readonly<Record<string, string>> = {
  host_stopping:
    "The holding host is handing over or shutting down; nothing was sent. Retry the resume once its successor lists the session (thread_read (tool.thread_read() in an eval cell) shows it).",
  host_unresponsive:
    "The holding host is alive but not answering new connections; nothing was sent. Retry after it answers, or run omo host ensure --json on this device.",
  device_unavailable:
    "The holding host could not take the request; nothing was sent. Retry when it serves the session.",
  host_overloaded: "The holding host is busy; nothing was sent. Retry the resume after a short wait.",
}

/** A supervisor refusal of one of the resume's own requests, thrown so the resume answers it as a host state. */
export class ResumeHostRefused extends Error {
  constructor(
    readonly code: string,
    readonly retryAfterMs?: number,
  ) {
    super(`the holding host refused the resume request (${code})`)
  }
}

export function hostRefusalOf(reply: RpcObject): ResumeHostRefused | undefined {
  if (reply.success !== false) return undefined
  const code = typeof reply.errorCode === "string" ? reply.errorCode : reply.error
  if (typeof code !== "string" || !isHostState(code)) return undefined
  return new ResumeHostRefused(code, refusalRetryAfter(reply.errorData))
}

/** The host-state code a successful hello describes: a supervisor that is stopping or whose engine stopped answering. */
export function lifecycleOf(info: RpcObject): string | undefined {
  return typeof info.lifecycle === "string" ? LIFECYCLE_CODES[info.lifecycle] : undefined
}

export function hostNotReady(thread: string, code: string, retryAfterMs?: number): ResumeAnswer {
  const overloaded = code === "host_overloaded" || code === "host_busy"
  const reason = currentThreadCode(code)
  return {
    kind: "error",
    error: threadToolFailure(
      overloaded ? "overloaded" : "device_unavailable",
      `The session was not resumed: its host is not taking requests (${reason}).`,
      overloaded ? NEXT_ACTION.host_overloaded : (NEXT_ACTION[reason] ?? NEXT_ACTION.device_unavailable),
      { thread, reason, effect: "none", ...(retryAfterMs === undefined ? {} : { retry_after_ms: retryAfterMs }) },
    ),
  }
}

function notAuthenticated(thread: string, code: string): ResumeAnswer {
  return {
    kind: "error",
    error: threadToolFailure(
      "device_unavailable",
      `The session was not resumed: this client and the holding host did not authenticate each other (${code}).`,
      "Nothing was sent. Resume from a session or omo command of the same agent dir as the host, or run omo host ensure --json on this device.",
      { thread, reason: code, effect: "none" },
    ),
  }
}

/** A hello the host did not answer with its protocol info: what it refused with, never an unsupported engine. */
export function helloRefused(thread: string, hello: RpcObject): ResumeAnswer {
  const code = typeof hello.errorCode === "string" ? hello.errorCode : hello.error
  if (code === "auth_required") return notAuthenticated(thread, code)
  const refusal = hostRefusalOf(hello)
  if (refusal !== undefined) return hostNotReady(thread, refusal.code, refusal.retryAfterMs)
  return {
    kind: "error",
    error: threadToolFailure(
      "device_unavailable",
      "The session was not resumed: the holding host refused the protocol handshake.",
      "Nothing was sent. Read the session with thread_read (tool.thread_read() in an eval cell), then retry the resume.",
      { thread, reason: "hello_refused", ...(typeof code === "string" ? { host_code: code } : {}), effect: "none" },
    ),
  }
}

export function resumeConnectionFailure(thread: string, error: unknown): ResumeAnswer | undefined {
  if (error instanceof ResumeHostRefused) return hostNotReady(thread, error.code, error.retryAfterMs)
  if (error instanceof RpcHostRefusalError) return hostNotReady(thread, error.code, error.retryAfterMs)
  if (error instanceof RpcIdentityError) return notAuthenticated(thread, error.code)
  return undefined
}
