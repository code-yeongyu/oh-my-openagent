import type { ApiRefusal } from "./protocol"

// The device invite routes' refusals (#14368) as the invite clients read them: the service's code as sent (the routes'
// own codes are none of the codes ApiRefusal knows), the detail's typed reason and counts, and retry-after in seconds.
// Only the invite clients import this, so the SDK root carries none of it.

export type InviteRefusalWire = {
  readonly code: string
  readonly status: number
  readonly reason?: string
  readonly used?: number
  readonly limit?: number
  readonly deviceId?: string
  readonly retryAfterSeconds?: number
}

// Plain reads, no schema object at module level: a module the root reaches through the service-auth barrel must leave
// nothing behind for the bundler to keep.
const field = <T>(detail: unknown, key: string, is: (value: unknown) => value is T): { [k: string]: T } => {
  const value: unknown = typeof detail === "object" && detail !== null ? Reflect.get(detail, key) : undefined
  return is(value) ? { [key]: value } : {}
}
const isReason = (value: unknown): value is string => typeof value === "string" && /^[a-z_]{1,64}$/.test(value)
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0
const isId = (value: unknown): value is string => typeof value === "string" && value !== ""

export function inviteRefusalWire(error: ApiRefusal): InviteRefusalWire {
  const detail = error.wire?.detail
  const retry = error.retryAfter
  return {
    code: error.wire?.code ?? error.code,
    status: error.status,
    ...field(detail, "reason", isReason),
    ...field(detail, "used", isCount),
    ...field(detail, "limit", isCount),
    ...field(detail, "deviceId", isId),
    ...(retry !== null && /^\d+$/.test(retry) ? { retryAfterSeconds: Number(retry) } : {}),
  }
}
