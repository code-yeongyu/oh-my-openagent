import { syncRequestHeaders } from "@oh-my-opencode/memory-core/sync-capabilities"
import { z } from "zod"
import { jsonRequest, type ServiceRefusal } from "./protocol"
import type { Session } from "./session"
import type { LiveDevice } from "./live-device"

export type { LiveDevice }

// The account's devices as `GET /v1/devices` lists them, read with this device's sign-in. One reader for every caller:
// the account machine interface (`omo-native/account-devices.ts`) and the shipped omo SDK.

const timestamp = z.string().min(1)
const listedSchema = z.object({
  devices: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      kind: z.string().optional(),
      platform: z.string().optional(),
      createdAt: timestamp.optional(),
      lastSeenAt: timestamp.optional(),
      current: z.boolean().optional(),
      revokedAt: timestamp.nullable(),
      machineBound: z.boolean().optional(),
      syncing: z.boolean().optional(),
      syncPrincipal: z.string().min(1).nullable().optional(),
    }),
  ),
})
type Listed = z.infer<typeof listedSchema>["devices"][number]

const live = (device: Listed): LiveDevice => ({
  id: device.id,
  name: device.name,
  ...(device.kind === undefined ? {} : { kind: device.kind }),
  ...(device.platform === undefined ? {} : { platform: device.platform }),
  ...(device.createdAt === undefined ? {} : { createdAt: device.createdAt }),
  ...(device.lastSeenAt === undefined ? {} : { lastSeenAt: device.lastSeenAt }),
  ...(device.machineBound === undefined ? {} : { machineBound: device.machineBound }),
  ...(device.syncing === undefined ? {} : { syncing: device.syncing }),
  ...(device.syncPrincipal === undefined ? {} : { syncPrincipal: device.syncPrincipal }),
  current: device.current === true,
})

/** `signal`, when given, ends the request: the caller cancelled or its deadline passed. */
export async function listLiveDevices(
  session: Pick<Session, "accessToken" | "request">,
  signal?: AbortSignal,
): Promise<LiveDevice[]> {
  const access = await session.accessToken()
  const body = await session.request("/v1/devices", {
    headers: syncRequestHeaders(access),
    ...(signal === undefined ? {} : { signal }),
  })
  return listedSchema
    .parse(body)
    .devices.filter((device) => device.revokedAt === null)
    .map(live)
}

/** Whether the account lists this device id as revoked (the live list drops such rows). */
export async function isDeviceRevoked(session: Pick<Session, "accessToken" | "request">, id: string): Promise<boolean> {
  const access = await session.accessToken()
  const body = await session.request("/v1/devices", { headers: syncRequestHeaders(access) })
  return listedSchema.parse(body).devices.some((device) => device.id === id && device.revokedAt !== null)
}

export type RevokeOutcome =
  | { readonly kind: "revoked"; readonly device: LiveDevice }
  | { readonly kind: "not_found" }
  | { readonly kind: "this_device" | "confirmation_mismatch" | "still_live"; readonly device: LiveDevice }

/**
 * Signs ANOTHER device of this account out, by id (#13189): the refusals are decided on a fresh list before any request,
 * and the revoke counts only once the account no longer lists the device. `confirmName`, when given, must equal the
 * device's current name. `thisDeviceId` is the stored credential's device: a service that omits or misreports `current`
 * never gets this device revoked. `listed` is a list the caller has just read (to resolve a name or prefix), so the
 * refusals are decided on it instead of a second read. `refusalOf` reads what the session threw, with the session owner's
 * own error classes (the SDK's enroll file holds the root's session).
 */
export async function revokeDevice(
  session: Pick<Session, "accessToken" | "request">,
  target: {
    readonly id: string
    readonly thisDeviceId: string | undefined
    readonly confirmName?: string
    readonly listed?: readonly LiveDevice[]
  },
  refusalOf: (error: unknown) => ServiceRefusal | undefined,
): Promise<RevokeOutcome> {
  const device = (target.listed ?? (await listLiveDevices(session))).find((listed) => listed.id === target.id)
  if (device === undefined) return { kind: "not_found" }
  if (device.current || device.id === target.thisDeviceId) return { kind: "this_device", device }
  if (target.confirmName !== undefined && target.confirmName !== device.name)
    return { kind: "confirmation_mismatch", device }
  const access = await session.accessToken()
  try {
    await session.request(`/v1/devices/${encodeURIComponent(device.id)}`, {
      method: "DELETE",
      headers: syncRequestHeaders(access),
    })
  } catch (error) {
    // Another caller revoked it between the list and the delete: the account answers 404 for a device it no longer has.
    const refusal = refusalOf(error)
    if (!(refusal?.code !== undefined && refusal.status === 404)) throw error
  }
  const stillLive = (await listLiveDevices(session)).some((listed) => listed.id === device.id)
  return stillLive ? { kind: "still_live", device } : { kind: "revoked", device }
}

/**
 * Renames a device of this account and answers it as the account lists it afterwards (undefined once the account no
 * longer lists it); the service answers 404 `not_found` for an id the account does not have.
 */
export async function renameDevice(
  session: Pick<Session, "accessToken" | "request">,
  id: string,
  name: string,
  signal?: AbortSignal,
): Promise<LiveDevice | undefined> {
  const access = await session.accessToken()
  await session.request(`/v1/devices/${encodeURIComponent(id)}`, {
    ...jsonRequest({ name }),
    method: "PATCH",
    headers: { ...syncRequestHeaders(access), "content-type": "application/json" },
    ...(signal === undefined ? {} : { signal }),
  })
  return (await listLiveDevices(session, signal)).find((device) => device.id === id)
}
