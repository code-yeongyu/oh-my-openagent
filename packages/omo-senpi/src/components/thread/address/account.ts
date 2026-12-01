import {
  deviceListing,
  deviceListingCause,
  type DeviceListing,
  type ListingCause,
} from "@oh-my-opencode/thread-address-core"
import type { RemoteClient, RemoteFailure } from "../../remote"
import type { ThreadToolFailure } from "../errors"
import { remoteReady } from "../remote/remote-ops"
import { deviceListing as oneDeviceListing, relayNotSetUp } from "../remote/address-book"
import type { HolderMemory, RemoteDevice, RemoteSessionRow, RemoteThreadSurface } from "../remote/ports"

const LOCAL_ONLY = "local"

/** This device's account id (null with no device service id) and the account's devices, from ONE `devices.list` round. */
export type AccountDevices = { readonly here: string | null; readonly devices: readonly RemoteDevice[] }

/**
 * The account as the thread tools read it, through the one remote client (#13414 4c): the device list names this device
 * on its self row, so "which device am I" and "is that device online" cost one round, never a `thisDevice` plus a
 * `devices` read. A client with no device service lists only its local self row: no id, no other device.
 */
export async function accountDevices(client: RemoteClient): Promise<AccountDevices> {
  const listed = await client.devices.list()
  if (listed.kind === "error") throw new Error(listed.message)
  // With no device service the self row is the placeholder id `local`; a service whose device list omits this device
  // still names it, on a self row of kind `local` that carries the account id.
  const self = listed.value.find((row) => row.self === true)
  const here = self === undefined || self.id === LOCAL_ONLY ? null : self.id
  return {
    here,
    devices: listed.value
      .filter((row) => row.id !== LOCAL_ONLY)
      .map((row) => ({ device: row.id, label: row.name, online: row.online })),
  }
}

// The roster readAccount keeps: accountDevices' rows plus when each device was last seen (a device_offline refusal names
// it). Kept apart from accountDevices because that one ships in omo.js, which has no byte budget left for the field.
async function rosterOf(client: RemoteClient): Promise<readonly RemoteDevice[]> {
  const listed = await client.devices.list()
  if (listed.kind === "error") throw new Error(listed.message)
  return listed.value
    .filter((row) => row.id !== LOCAL_ONLY)
    .map((row) => ({
      device: row.id,
      label: row.name,
      online: row.online,
      ...(typeof row.last_seen_ms === "number" ? { last_seen_ms: row.last_seen_ms } : {}),
    }))
}

/**
 * The listing rows whose device is still on the account: in its roster, or this device (the roster may leave this
 * device out). A removed device's cached rows go (#13505); an offline one keeps its rows. With no roster (`undefined`)
 * nothing can be judged, so every row stays.
 */
function onAccount(
  rows: readonly RemoteSessionRow[],
  roster: readonly RemoteDevice[] | undefined,
  here: string | null,
): readonly RemoteSessionRow[] {
  if (roster === undefined) return rows
  const listed = new Set(roster.map((row) => row.device))
  return rows.filter((row) => row.device === here || listed.has(row.device))
}

/**
 * The device service state (`connected`, `plan_required`, ...) and this device's account id from the same status
 * round, so a caller that checks the relay needs no device read to know which device it is on.
 */
export async function accountState(
  client: RemoteClient,
): Promise<{ readonly state: string; readonly here: string | null; readonly signInReason?: string } | RemoteFailure> {
  const status = await client.service.status()
  if (status.kind === "error") return status
  // omo#15863: why a sign_in_required service asks for sign-in, when it said (a 0.1.31+ service, asked by status.get).
  const reason = status.value.detail?.sign_in_reason
  return {
    state: status.value.state,
    here: status.value.device?.id ?? null,
    ...(reason === undefined ? {} : { signInReason: reason }),
  }
}

/** The account in one read: this device, its roster, the listing rows of devices still on it, each device's listing. */
export type Account = {
  readonly host_counts?: Readonly<Record<string, unknown>>
  readonly here: string | null
  readonly devices: readonly RemoteDevice[]
  /** The roster as read; undefined when it could not be read (then no row is judged by it). */
  readonly roster: readonly RemoteDevice[] | undefined
  readonly rows: readonly RemoteSessionRow[]
  readonly incomplete: readonly string[]
  readonly listingOf: (device: string) => DeviceListing
  /** Why the device's listing is `incomplete` this round (#15258); undefined for a device listed in full or offline. */
  readonly listingCauseOf: (device: string) => ListingCause | undefined
  /** #15119: how many sessions the device keeps on disk that its listing does not carry, when the service names it. */
  readonly unlistedOf: (device: string) => number | undefined
  /** The device an earlier round listed `id` on (a thread id or listing key), when that device missed this round. */
  readonly missedHolder: (id: string) => string | undefined
  /**
   * The row an earlier round (this process or, through `RemoteThreadSurface.lastHolders`, an earlier one) listed `id` on
   * another device, when that device did not list in full this round: offline with its rows dropped, missed, or gone from
   * the roster (#15277). A device that listed in full without `id` no longer holds it, so it answers undefined.
   */
  readonly lastHolder: (id: string) => RemoteSessionRow | undefined
}

export type AccountRead =
  | { readonly kind: "account"; readonly account: Account }
  /** No relay is set up here: every address resolves as on a device with no account. */
  | { readonly kind: "none" }
  /** A configured relay that is failing, or a plan without one: answered before not_found. */
  | { readonly kind: "unavailable"; readonly error: ThreadToolFailure }

// The row each thread id (durable id and listing key) was last listed on, per sessions port, so a thread whose device
// misses one round, or whose rows later leave the listing, is still tied to it (#14172, #15277). A name is never
// remembered: names change. Bounded; the id listed longest ago leaves first. A port whose surface carries `lastHolders`
// starts from the rows an earlier process saved, and saves again whenever an id moves to another device or session.
export const LAST_LISTED_MAX = 4096
const lastListed = new WeakMap<object, Promise<Map<string, RemoteSessionRow>>>()

const rowIds = (row: RemoteSessionRow): readonly string[] =>
  [...new Set([row.durable_id ?? "", row.session_id])].filter((id) => id.length > 0)

// One load per port, shared by every resolution that starts before it settles.
function memoryOf(port: object, saved: HolderMemory | undefined): Promise<Map<string, RemoteSessionRow>> {
  const known = lastListed.get(port)
  if (known !== undefined) return known
  const loading = (saved?.load() ?? Promise.resolve([])).then((rows) => {
    const ids = new Map<string, RemoteSessionRow>()
    for (const row of rows) for (const id of rowIds(row)) ids.set(id, row)
    return ids
  })
  lastListed.set(port, loading)
  return loading
}

// Updates the memory in place and returns how it read BEFORE this round: only the entries this round overwrote, added or
// evicted are kept aside, so a resolution never copies the whole map.
async function remember(
  port: object,
  rows: readonly RemoteSessionRow[],
  saved: HolderMemory | undefined,
): Promise<{ readonly before: (id: string) => string | undefined; readonly now: Map<string, RemoteSessionRow> }> {
  const ids = await memoryOf(port, saved)
  const before = new Map<string, string | undefined>()
  let moved = false
  const keep = (id: string) => {
    if (!before.has(id)) before.set(id, ids.get(id)?.device)
  }
  for (const row of rows)
    for (const id of rowIds(row)) {
      keep(id)
      const old = ids.get(id)
      if (old === undefined || old.device !== row.device || old.session_id !== row.session_id) moved = true
      ids.delete(id)
      ids.set(id, row)
      const oldest = ids.size > LAST_LISTED_MAX ? ids.keys().next() : undefined
      if (oldest !== undefined && oldest.done !== true) {
        keep(oldest.value)
        ids.delete(oldest.value)
      }
    }
  if (moved && saved !== undefined) saved.save([...new Set(ids.values())])
  return { before: (id) => (before.has(id) ? before.get(id) : ids.get(id)?.device), now: ids }
}

/** The status round of a resolution: this device's id, or why the relay cannot be used. */
export type Ready = Awaited<ReturnType<typeof remoteReady>>

/** What a resolution already read and hands in, so it reads each thing once. */
export type AccountReads = {
  /** The resolution's one status round. */
  readonly ready?: Promise<Ready>
  /** The roster as already read (`undefined`: it could not be read). */
  readonly roster?: readonly RemoteDevice[] | undefined
  /** Read only this device's listing (#12709): a device-qualified address never waits on the whole round. */
  readonly device?: string
}

const notReady = (ready: Exclude<Ready, { readonly here: string | null }>): AccountRead =>
  relayNotSetUp(ready.error) ? { kind: "none" } : { kind: "unavailable", error: ready.error }

const rosterRead = (remote: RemoteThreadSurface): Promise<readonly RemoteDevice[] | undefined> =>
  rosterOf(remote.client).then(
    (devices) => devices,
    () => undefined,
  )

/** The account from a roster alone, no listing read: what a resolution on this device's own book needs. */
export function rosterAccount(here: string | null, roster: readonly RemoteDevice[] | undefined): Account {
  const listing = { rows: [], incomplete: [] }
  const online = (roster ?? []).map((device) => ({ id: device.device, online: device.online }))
  return {
    here,
    devices: roster ?? [],
    roster,
    rows: [],
    incomplete: [],
    listingOf: (device) => deviceListing(device, listing, online),
    listingCauseOf: () => undefined,
    unlistedOf: () => undefined,
    missedHolder: () => undefined,
    lastHolder: () => undefined,
  }
}

/** The status round and the roster, no listing: enough to resolve a device part (#12709). */
export async function readRoster(remote: RemoteThreadSurface, ready: Promise<Ready>): Promise<AccountRead> {
  const read = await ready
  if ("kind" in read) return notReady(read)
  return { kind: "account", account: rosterAccount(read.here, await rosterRead(remote)) }
}

/**
 * ONE status read, ONE roster read and ONE listing round (design section 1): this device's id, the account's devices, the
 * listing rows of devices still on it, and how this round listed each device. A roster that cannot be read judges no row
 * (every row stays) and lists every device as the listing names it. `given` hands in what the resolution already read,
 * and `device` narrows the listing to that one device.
 */
export async function readAccount(remote: RemoteThreadSurface, given: AccountReads = {}): Promise<AccountRead> {
  const ready = await (given.ready ?? remoteReady(remote))
  if ("kind" in ready) return notReady(ready)
  const [listing, roster] = await Promise.all([
    given.device !== undefined
      ? oneDeviceListing(remote, given.device)
      : remote.sessions.listing !== undefined
        ? remote.sessions.listing()
        : remote.sessions.sessions().then((rows) => ({ rows, incomplete: [] as readonly string[] })),
    "roster" in given ? Promise.resolve(given.roster) : rosterRead(remote),
  ])
  const { before: earlier, now: remembered } = await remember(remote.sessions, listing.rows, remote.lastHolders)
  const here = ready.here
  const online = (roster ?? []).map((device) => ({ id: device.device, online: device.online }))
  const missing = new Set(listing.incomplete)
  const onRoster = (device: string) => roster === undefined || roster.some((row) => row.device === device)
  return {
    kind: "account",
    account: {
      here,
      devices: roster ?? [],
      roster,
      rows: onAccount(listing.rows, roster, here),
      incomplete: listing.incomplete,
      ...("host_counts" in listing ? { host_counts: listing.host_counts } : {}),
      listingOf: (device) => deviceListing(device, listing, online),
      listingCauseOf: (device) =>
        deviceListing(device, listing, online) === "incomplete"
          ? deviceListingCause(
              device,
              listing,
              listing.rows.filter((row) => row.device === device && row.source !== "cache").length,
            )
          : undefined,
      unlistedOf: (device) => ("unlisted" in listing ? listing.unlisted?.[device] : undefined),
      missedHolder: (id) => {
        const device = earlier(id)
        return device !== undefined && device !== here && missing.has(device) ? device : undefined
      },
      lastHolder: (id) => {
        const row = remembered.get(id)
        if (row === undefined || row.device === here) return undefined
        return !onRoster(row.device) || deviceListing(row.device, listing, online) !== "listed" ? row : undefined
      },
    },
  }
}
