// The device invite routes' refusals (#14368) as the invite clients read them: the typed reason and counts in the detail
// the service sent (its code, status and retry-after are already plain fields of a ServiceRefusal). Only the invite
// clients import this, so the SDK root carries none of it.

export type InviteRefusalDetail = {
  readonly reason?: string
  /** With the `enrollment_grant` reason: which of the grant's bounds refused it, and the name prefix it requires. */
  readonly refusal?: string
  readonly namePrefix?: string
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

/** An enrollment grant's refusals (the contract's ENROLLMENT_GRANT_REFUSALS) in the client's codes. */
export type GrantRefusalCode =
  | "grant_unknown"
  | "grant_revoked"
  | "grant_expired"
  | "grant_exhausted"
  | "grant_name_prefix"
  | "grant_provider"
  | "not_spender"
const GRANT_REFUSAL = /^(?:unknown|revoked|expired|exhausted|name_prefix|provider)$/

/** The client's code for a grant refusal the service named; undefined for one this client does not know. */
export const grantRefusalCode = (refusal: string | undefined): GrantRefusalCode | undefined =>
  refusal === "not_spender"
    ? refusal
    : refusal !== undefined && GRANT_REFUSAL.test(refusal)
      ? (`grant_${refusal}` as GrantRefusalCode)
      : undefined
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0
const isId = (value: unknown): value is string => typeof value === "string" && value !== ""

export const inviteRefusalDetail = (detail: unknown): InviteRefusalDetail => ({
  ...field(detail, "reason", isReason),
  ...field(detail, "refusal", isReason),
  ...field(detail, "namePrefix", isId),
  ...field(detail, "used", isCount),
  ...field(detail, "limit", isCount),
  ...field(detail, "deviceId", isId),
})
