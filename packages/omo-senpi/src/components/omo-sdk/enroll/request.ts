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

/** This device invites the target (#14368): no code and no person; the invite never leaves the SDK. */
export type EnrollWithInvite = EnrollBase & { readonly via: "invite" }

export type EnrollRequest = EnrollWithCode | EnrollWithInvite

export type RequestProblem = "invalid_target" | "invalid_device_name" | "invalid_via" | "missing_on_user_code"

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
  return undefined
}
