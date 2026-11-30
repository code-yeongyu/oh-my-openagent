import { syncRequestHeaders } from "@oh-my-opencode/memory-core/sync-capabilities"
import {
  accessTokenClaims,
  DEVICE_INVITE,
  epochSeconds,
  INVITE_ISSUER,
  type InviteMintBody,
  inviteMintTranscript,
  newJti,
} from "./device-invite"
import { inviteRefusalDetail } from "./device-invite-refusal"
import { jsonRequest, type ServiceRefusal } from "./protocol"
import type { Session } from "./session"

// The inviting device's half (#14368): it mints an invite for exactly the key a new machine reported, proving its own
// registered key in a mint assertion (decision 1). The invite is in the minted answer only; a refusal is typed, and no
// answer here carries a service message.

export type MintRefusalCode =
  | "invites_unavailable"
  | "invites_off"
  | "email_unverified"
  | "rate_limited"
  | "device_limit"
  | "key_known"
  | "device_revoked"
  | "not_a_machine_device"
  | "access_not_open"
  | "clock_skew"
  | "signed_out"
  | "accounts_unreachable"
  | "invalid_response"

export type MintAnswer =
  | { readonly kind: "minted"; readonly invite: string; readonly issuer: string }
  | {
      readonly kind: "refused"
      readonly code: MintRefusalCode
      readonly details?: Readonly<Record<string, unknown>>
    }

const refused = (code: MintRefusalCode, details?: Readonly<Record<string, unknown>>): MintAnswer => ({
  kind: "refused",
  code,
  ...(details === undefined ? {} : { details }),
})

/** The mint route's typed refusals (the service's mint-route.ts) in this client's codes. */
function mintRefusal({ status, code, detail, retryAfterSeconds }: ServiceRefusal): MintAnswer {
  if (code === undefined) return status === 404 ? refused("invites_unavailable") : refused("accounts_unreachable")
  const { reason, used, limit } = inviteRefusalDetail(detail)
  // The typed code decides first: its status (a 401 device_revoked, say) must not read as a generic one.
  switch (code) {
    case "rate_limited":
      return refused("rate_limited", retryAfterSeconds === undefined ? undefined : { retryAfterSeconds })
    case "not_available":
      return refused("invites_off")
    case "conflict":
      return refused("key_known")
    case "device_revoked":
      return refused("device_revoked")
    case "access_not_open":
      return refused("access_not_open")
    case "clock_skew":
      return refused("clock_skew")
    case "entitlement_required":
      return reason === "device_limit"
        ? refused("device_limit", {
            ...(used === undefined ? {} : { used }),
            ...(limit === undefined ? {} : { limit }),
          })
        : refused("invalid_response", { code })
    case "forbidden":
      return reason === "email_unverified" ? refused("email_unverified") : refused("not_a_machine_device")
  }
  // Both routes answer as an unknown route while the service variable is off (decision 1).
  if (status === 404) return refused("invites_unavailable")
  if (status === 401) return refused("signed_out")
  if (status === 429) return refused("rate_limited")
  if (status !== undefined && status >= 500) return refused("accounts_unreachable", { status })
  return refused("invalid_response", { code })
}

export type MintOptions = {
  /** Signs a transcript with this device's registered key; the key itself never reaches this module. */
  readonly sign: (transcript: string) => string
  /**
   * Reads what the session threw. The session can come from another bundle (the SDK root's, for the enroll file), whose
   * error classes are not this module's, so the session's owner supplies the classifier built from its own.
   */
  readonly refusalOf: (error: unknown) => ServiceRefusal | undefined
  readonly now?: () => number
}

/** `POST /v1/device-invites`, authenticated by the access token and the mint assertion. */
export async function mintDeviceInvite(
  session: Pick<Session, "accessToken" | "request">,
  body: InviteMintBody,
  options: MintOptions,
): Promise<MintAnswer> {
  const answerRefusal = (error: unknown): MintAnswer => {
    const refusal = options.refusalOf(error)
    if (refusal === undefined) throw error
    return mintRefusal(refusal)
  }
  let access: string
  try {
    access = await session.accessToken()
  } catch (error) {
    return answerRefusal(error)
  }
  const { iss, acc, dev } = accessTokenClaims(access)
  if (dev === undefined) return refused("not_a_machine_device")
  if (iss === undefined || acc === undefined || !INVITE_ISSUER.test(iss))
    return refused("invalid_response", { code: "token_claims" })
  const iat = epochSeconds((options.now ?? Date.now)())
  const jti = newJti()
  const signature = options.sign(inviteMintTranscript(iss, { acc, dev, iat, jti }, body))
  const request = jsonRequest({ ...body, iat, jti, signature })
  let answer: unknown
  try {
    answer = await session.request("/v1/device-invites", {
      ...request,
      headers: { ...syncRequestHeaders(access), "content-type": "application/json" },
    })
  } catch (error) {
    return answerRefusal(error)
  }
  const invite = typeof answer === "object" && answer !== null ? Reflect.get(answer, "invite") : undefined
  if (typeof invite !== "string" || !DEVICE_INVITE.test(invite)) return refused("invalid_response", { code: "invite" })
  return { kind: "minted", invite, issuer: iss }
}
