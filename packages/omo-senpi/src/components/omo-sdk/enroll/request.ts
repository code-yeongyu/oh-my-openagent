import type { UserCode } from "../account/types"
import type { EnrollTarget } from "./target"

type EnrollBase = {
  readonly target: EnrollTarget
  readonly deviceName?: string
  readonly signal?: AbortSignal
}

/** The default route: a person approves the code the target shows. */
export type EnrollWithCode = EnrollBase & {
  readonly via?: "code"
  /** Replace this machine's earlier device when the account already has one for it. */
  readonly replace?: boolean
  /** Called once with the code a person approves; the only place the codes leave the SDK. */
  readonly onUserCode: (code: UserCode) => void | Promise<void>
}

/**
 * This device invites the target (#14368): no code and no person; the invite never leaves the SDK. With `grant`, the invite
 * is spent from a person's enrollment grant (agent-skills#309) inside its bounds, signed for the agent session `session`.
 */
export type EnrollWithInvite = EnrollBase & {
  readonly via: "invite"
  readonly grant?: string
  readonly session?: string
  readonly provider?: string
}

export type EnrollRequest = EnrollWithCode | EnrollWithInvite

export type RequestProblem =
  | "invalid_target"
  | "invalid_device_name"
  | "invalid_via"
  | "missing_on_user_code"
  | "grant_needs_invite"
  | "missing_grant"
  | "missing_session"

const isFunction = (value: unknown): boolean => typeof value === "function"

export function requestProblem(request: EnrollRequest): RequestProblem | undefined {
  const { target } = request
  if (typeof target?.name !== "string" || !isFunction(target.exec) || !isFunction(target.spawn)) return "invalid_target"
  const name = request.deviceName
  if (name !== undefined && (name.trim() === "" || name.length > 128 || /[\u0000-\u001f]/.test(name)))
    return "invalid_device_name"
  // An eval cell calls enroll untyped, so the route and its callback are checked here, not trusted from the type.
  const via: unknown = request.via
  if (via !== undefined && via !== "code" && via !== "invite") return "invalid_via"
  if (request.via !== "invite" && !isFunction(request.onUserCode)) return "missing_on_user_code"
  // The grant's fields: only the invite route spends a grant, and a spend names its session. The root's input schema
  // holds each field's shape; the service enforces the grant's bounds.
  const { grant, session, provider } = request as Partial<EnrollWithInvite>
  if (grant !== undefined && request.via !== "invite") return "grant_needs_invite"
  if (grant === undefined && (session !== undefined || provider !== undefined)) return "missing_grant"
  if (grant !== undefined && session === undefined) return "missing_session"
  return undefined
}
