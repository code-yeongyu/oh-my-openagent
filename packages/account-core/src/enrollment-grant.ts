import { syncRequestHeaders } from "@oh-my-opencode/memory-core/sync-capabilities"
import { type GrantRefusalCode, grantRefusalCode, inviteRefusalDetail } from "./device-invite-refusal"
import { jsonRequest, type ServiceRefusal } from "./protocol"
import type { Session } from "./session"

// A person's enrollment grant (agent-skills#309) as the spending device reads and uses it, past the spend itself
// (device-invite-mint.ts): the name prefix the grant requires, from the account's device listing, and the revoke of a
// device this device enrolled under it in one agent session. Plain reads, no schema object at module level, like
// device-invite-refusal.ts: only the SDK's enroll file reaches this module.

/** The name prefix the account lists for this grant; undefined when it lists no such grant. */
export async function enrollmentGrantPrefix(
  session: Pick<Session, "accessToken" | "request">,
  grant: string,
): Promise<string | undefined> {
  const access = await session.accessToken()
  const body = await session.request("/v1/devices", { headers: syncRequestHeaders(access) })
  const grants: unknown = typeof body === "object" && body !== null ? Reflect.get(body, "enrollmentGrants") : undefined
  if (!Array.isArray(grants)) return undefined
  const listed: unknown = grants.find(
    (row: unknown) => typeof row === "object" && row !== null && Reflect.get(row, "id") === grant,
  )
  const prefix: unknown = typeof listed === "object" && listed !== null ? Reflect.get(listed, "namePrefix") : undefined
  return typeof prefix === "string" && prefix !== "" ? prefix : undefined
}

export type GrantDeviceRevokeCode =
  GrantRefusalCode | "not_found" | "signed_out" | "accounts_unreachable" | "invalid_response"

export type GrantDeviceRevokeAnswer =
  | { readonly kind: "revoked" }
  | {
      readonly kind: "refused"
      readonly code: GrantDeviceRevokeCode
      readonly details?: Readonly<Record<string, unknown>>
    }

function revokeRefusal({ status, code, detail }: ServiceRefusal): GrantDeviceRevokeAnswer {
  const refused = (
    to: GrantDeviceRevokeCode,
    details?: Readonly<Record<string, unknown>>,
  ): GrantDeviceRevokeAnswer => ({
    kind: "refused",
    code: to,
    ...(details === undefined ? {} : { details }),
  })
  const { reason, refusal } = inviteRefusalDetail(detail)
  const grant = code === "forbidden" && reason === "enrollment_grant" ? grantRefusalCode(refusal) : undefined
  if (grant !== undefined) return refused(grant)
  if (status === 401 || code === "device_revoked") return refused("signed_out")
  if (status === 404) return refused("not_found")
  if (status !== undefined && status >= 500) return refused("accounts_unreachable", { status })
  return refused("invalid_response", { ...(code === undefined ? {} : { code }) })
}

/**
 * `POST /v1/account/enrollment-grants/:id/devices/:deviceId/revoke`: signs out a device this device enrolled under the
 * grant, in the agent session `session` names. The service refuses not_spender for any other device, spender or session,
 * so `session` must be the string the spend signed.
 */
export async function revokeGrantDevice(
  session: Pick<Session, "accessToken" | "request">,
  target: { readonly grant: string; readonly deviceId: string; readonly session: string },
  refusalOf: (error: unknown) => ServiceRefusal | undefined,
): Promise<GrantDeviceRevokeAnswer> {
  const path = `/v1/account/enrollment-grants/${encodeURIComponent(target.grant)}/devices/${encodeURIComponent(target.deviceId)}/revoke`
  try {
    const access = await session.accessToken()
    await session.request(path, {
      ...jsonRequest({ session: target.session }),
      headers: { ...syncRequestHeaders(access), "content-type": "application/json" },
    })
  } catch (error) {
    const refusal = refusalOf(error)
    if (refusal === undefined) throw error
    return revokeRefusal(refusal)
  }
  return { kind: "revoked" }
}
