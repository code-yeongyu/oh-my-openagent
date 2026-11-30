import { syncRequestHeaders } from "@oh-my-opencode/memory-core/sync-capabilities"
import { z } from "zod"
import { jsonRequest } from "./protocol"
import type { Session } from "./session"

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

/** A device the account still lists as signed in; `current` is the device whose token made the request. */
export type LiveDevice = {
  readonly id: string
  readonly name: string
  readonly kind?: string
  readonly platform?: string
  readonly createdAt?: string
  readonly lastSeenAt?: string
  readonly machineBound?: boolean
  /** Whether the device takes part in the account's memory sync; absent when the service is older than the field. */
  readonly syncing?: boolean
  /**
   * The id memory sync names this device by (derived from its signing key), as the service lists it: null when its key
   * is not one a sync keyring could hold, absent when the service is older than the field.
   */
  readonly syncPrincipal?: string | null
  readonly current: boolean
}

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

export async function listLiveDevices(session: Pick<Session, "accessToken" | "request">): Promise<LiveDevice[]> {
  const access = await session.accessToken()
  const body = await session.request("/v1/devices", { headers: syncRequestHeaders(access) })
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

/**
 * Renames a device of this account and answers it as the account lists it afterwards (undefined once the account no
 * longer lists it); the service answers 404 `not_found` for an id the account does not have.
 */
export async function renameDevice(
  session: Pick<Session, "accessToken" | "request">,
  id: string,
  name: string,
): Promise<LiveDevice | undefined> {
  const access = await session.accessToken()
  await session.request(`/v1/devices/${encodeURIComponent(id)}`, {
    ...jsonRequest({ name }),
    method: "PATCH",
    headers: { ...syncRequestHeaders(access), "content-type": "application/json" },
  })
  return (await listLiveDevices(session)).find((device) => device.id === id)
}
