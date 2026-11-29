import type { UserCode } from "../account/sign-in"
import type { EnrollTarget } from "./target"

export type EnrollRequest = {
  readonly target: EnrollTarget
  readonly deviceName?: string
  /** Replace this machine's earlier device when the account already has one for it. */
  readonly replace?: boolean
  /** Called once with the code a person approves; the only place the codes leave the SDK. */
  readonly onUserCode: (code: UserCode) => void | Promise<void>
  readonly signal?: AbortSignal
}

export type RequestProblem = "invalid_target" | "invalid_device_name"

const isFunction = (value: unknown): boolean => typeof value === "function"

export function requestProblem(request: EnrollRequest): RequestProblem | undefined {
  const { target } = request
  if (
    typeof target?.name !== "string" ||
    !isFunction(target.exec) ||
    !isFunction(target.spawn)
  )
    return "invalid_target"
  const name = request.deviceName
  if (name !== undefined && (name.trim() === "" || name.length > 128 || /[\u0000-\u001f]/.test(name)))
    return "invalid_device_name"
  return undefined
}
