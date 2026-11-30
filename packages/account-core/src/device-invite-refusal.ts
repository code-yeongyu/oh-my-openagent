// The device invite routes' refusals (#14368) as the invite clients read them: the typed reason and counts in the detail
// the service sent (its code, status and retry-after are already plain fields of a ServiceRefusal). Only the invite
// clients import this, so the SDK root carries none of it.

export type InviteRefusalDetail = {
  readonly reason?: string
  readonly used?: number
  readonly limit?: number
  readonly deviceId?: string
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

export const inviteRefusalDetail = (detail: unknown): InviteRefusalDetail => ({
  ...field(detail, "reason", isReason),
  ...field(detail, "used", isCount),
  ...field(detail, "limit", isCount),
  ...field(detail, "deviceId", isId),
})
