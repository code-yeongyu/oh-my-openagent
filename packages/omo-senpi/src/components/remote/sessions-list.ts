import { deviceListing, mergeRows, resolveDevice, rowKey, rowName } from "@oh-my-opencode/thread-address-core"
import type { ListingResult, ListingRevision, ListingRow } from "@oh-my-opencode/device-service-core/device-service"
import type { ClientCore } from "./client"
import { DEADLINES, withinDeadline } from "./deadlines"
import { type DeviceConnection, localSelfRow, ok } from "./device-connection"
import { deviceRefusal } from "./resolve"
import { handleOf } from "./seams"
import type { LocalListing } from "./sessions-local-list"
import type { DeviceRow, Opts, R, RemoteFailure, SessionRow, SessionsList, SessionsListFilter } from "./types"
import { unknownDevice } from "./unknown-device"

/**
 * The one row of a device the listing names but the roster misses (#13402), for every answer that shows it: offline, as
 * sessions.list shows it, so one device never reads online in one answer and offline in another. The resolver's need-online
 * gate does not read this row: such a device answered the listing round, so it is not known offline (resolve.ts).
 */
export const listingNamedDevice = (id: string): DeviceRow => ({
  id,
  name: id,
  kind: "unknown",
  platform: "unknown",
  online: false,
  last_seen_ms: null,
  caps: { attach: true, machine: false, control: false },
})

/**
 * A --device filter as the device table prints it (id, `here`, name, a unique 6+ id prefix), through the core resolver over
 * the roster: the device's id, or the refusal when the text names several devices. A device the roster misses is passed
 * on as typed, because the listing may still name it (#13402); the listing then decides whether it is unknown.
 */
function deviceFilter(devices: readonly DeviceRow[], text: string): string | RemoteFailure {
  const here = devices.find((row) => row.self === true && row.kind !== "local")?.id ?? null
  const resolved = resolveDevice({ here, devices }, text, { online: false })
  if (resolved.kind === "ok") return resolved.device.id
  return resolved.refusal.reason === "no_device" ? text : deviceRefusal(resolved.refusal)
}

/** A row named by the one naming function (design section 6): an unnamed session shows its fallback and says so. */
export function named(row: SessionRow): SessionRow {
  const { name, unnamed } = rowName({ name: row.title, folder: row.project })
  return unnamed ? { ...row, name, unnamed: true } : row
}

/** `sessions.list` over the client's own connection and this device's engine. */
export function createSessionsList({
  deps,
  timers,
  member,
  localSessions,
  listDevices,
}: Pick<ClientCore, "deps" | "timers" | "member" | "localSessions"> &
  Pick<DeviceConnection, "listDevices">): ClientCore["sessionsList"] {
  /**
   * This device's own sessions, under a bound of their own that ends before the listing's (#13787 review L1): a host that
   * takes list_sessions and never answers leaves this device unanswered, never the whole listing a timeout.
   */
  const localRowsBefore = async (end: number, self: DeviceRow): Promise<LocalListing> => {
    const ms = Math.max(0, Math.min(DEADLINES.sessionsListLocal, end - timers.now() - 1))
    // Map endpoint replies only on timeout. A complete view keeps its registry order.
    const replies: (() => readonly SessionRow[])[] = []
    const answered = await withinDeadline(timers, undefined, ms, false, async () => {
      const leg = await localSessions()
      return ok(leg === undefined ? undefined : await leg.rows(self, (rows) => replies.push(rows)))
    })
    if (answered.kind === "ok" && answered.value !== undefined) return answered.value
    return { rows: replies.flatMap((rows) => rows()), complete: false }
  }

  const filtered = (input: readonly SessionRow[], filter?: SessionsListFilter) => {
    // Only a real name is an address, so a name filter never matches a fallback.
    const wanted = filter?.name?.toLowerCase()
    return input
      .map(named)
      .filter((row) => filter?.state === undefined || row.state === filter.state)
      .filter((row) => filter?.project === undefined || row.project === filter.project)
      .filter(
        (row) =>
          (filter?.archived === undefined || row.archived === filter.archived) &&
          (wanted === undefined || (row.unnamed !== true && row.name.toLowerCase() === wanted)),
      )
  }
  // Design section 6's order, as thread_list runs it: read -> identity -> merge -> name -> state -> filter. Nothing is capped.
  return async (filter?: SessionsListFilter, opts?: Opts): R<SessionsList> => {
    const here = () =>
      withinDeadline(timers, opts, DEADLINES.sessionsList, false, async () => {
        const self = localSelfRow()
        const local = await localRowsBefore(timers.now() + (opts?.deadlineMs ?? DEADLINES.sessionsList), self)
        return ok({ revision: 0, rows: filtered(local.rows, filter), unanswered: local.complete ? [] : [self] })
      })
    if (deps.ownDevice && filter?.device === "local") return here()
    const result = await member<SessionsList>(opts, DEADLINES.sessionsList, false, async (svc) => {
      if (deps.ownDevice && filter?.device === undefined && (await svc.thisDevice()) === null) return here()
      // The listing's own deadline, whose clock member starts as this body does.
      const end = timers.now() + (opts?.deadlineMs ?? DEADLINES.sessionsList)
      // A device filter is resolved before the listing is read, within this one call (the CLI's one-call budget).
      const roster = filter?.device === undefined ? undefined : await listDevices(svc)
      const device =
        roster === undefined || filter?.device === undefined ? filter?.device : deviceFilter(roster, filter.device)
      if (typeof device === "object") return device
      const rosterPromise = roster ?? listDevices(svc)
      let latest: ListingRevision | undefined
      const relayMs = Math.max(0, end - timers.now() - 1)
      const relay = withinDeadline(
        timers,
        opts?.signal ? { signal: opts.signal } : undefined,
        relayMs,
        false,
        async () =>
          ok(
            await svc.sessions(
              {
                ...(device === undefined ? {} : { device }),
                ...(filter?.project === undefined ? {} : { project: filter.project }),
                ...(filter?.state === undefined ? {} : { state: filter.state }),
              },
              (revision) => {
                latest = revision
              },
            ),
          ),
      )
      const devices = await rosterPromise
      const byId = new Map(devices.map((row) => [row.id, row]))
      const deviceOf = (id: string): DeviceRow => byId.get(id) ?? listingNamedDevice(id)
      // This device's own sessions come from its own operator endpoint (#13787): the service's listing does not carry
      // the asking device's sessions.
      const self = devices.find((row) => row.self === true && (deps.ownDevice || row.kind !== "local"))
      const readSelf = self !== undefined && (device === undefined || device === self.id)
      const [answer, local] = await Promise.all([relay, readSelf ? localRowsBefore(end, self) : undefined])
      let listing: ListingResult
      if (answer.kind === "ok") listing = answer.value
      else {
        if (answer.code !== "timeout" || (latest === undefined && !local?.rows.length)) return answer
        // A revision replaces the whole view. Without the final round states only live rows prove a reply.
        const snapshot = latest ?? { query_id: "", revision: 0, rows: [], incomplete: [] }
        const live = new Set(snapshot.rows.filter((row) => row.source === "live").map((row) => row.device))
        const missing = devices.filter(
          (row) => !row.self && (device === undefined || row.id === device) && !live.has(row.id),
        )
        listing = { ...snapshot, devices: {}, incomplete: [...snapshot.incomplete, ...missing.map((row) => row.id)] }
      }
      const unknown = unknownDevice(device, byId, listing)
      if (unknown !== undefined) return unknown
      // One thread, one row: this device's rows from its own endpoint, and a listing row whose thread this device already
      // lists is not listed again. A listing row of this device that its endpoint does not list stays: with no operator
      // endpoint running here (or one that did not answer) it is the only row of that session. Only a client that picks
      // its own engine drops it, since the row may belong to another engine of this device.
      const merged = mergeRows(
        (local?.rows ?? []).map((row) => ({ key: row.durable_id ?? row.thread, device: row.device.id, row })),
        listing.rows
          .filter((row) => !deps.ownDevice || row.device !== self?.id)
          .map((row) => ({
            key: rowKey({ device: row.device, session_id: row.session_id, ...durableIdOf(row) }),
            device: row.device,
            row: sessionRow(row, deviceOf(row.device)),
          })),
        null,
      )
      // A device that missed the round, or whose answer was cut short, lists cached rows at most: the core's one rule.
      const round = {
        incomplete: [...listing.incomplete, ...(readSelf && !local?.complete ? [self.id] : [])],
        states: listing.devices,
      }
      const unanswered = [...new Set([...Object.keys(listing.devices), ...round.incomplete])]
        .filter((id) => device === undefined || id === device)
        .filter((id) => !(readSelf && id === self.id && local?.complete))
        .filter((id) => deviceListing(id, round, []) === "incomplete")
        .map(deviceOf)
      const rows = filtered(
        merged.map((entry) => entry.row),
        filter,
      )
      return ok({ revision: listing.revision, rows, unanswered })
    })

    if (
      deps.ownDevice &&
      filter?.device === undefined &&
      result.kind === "error" &&
      result.code === "device_unavailable" &&
      result.details?.["reason"] === "service_not_installed"
    )
      return here()
    return result
  }
}

// The listing carries one display name per session (its title), and from rows 4 its model and archived flag (a service
// before rows 4 lists neither: unarchived, model unknown). The handle is the `<device>/<session>` form seam 1 parses.
const sessionRow = (row: ListingRow, device: DeviceRow): SessionRow => ({
  thread: handleOf(row.device, row.session_id),
  ...durableIdOf(row),
  name: row.title,
  title: row.title,
  device,
  project: row.project,
  path: row.path,
  state: row.state,
  archived: row.archived === true,
  ...(row.model === undefined ? {} : { model: `${row.model.provider}/${row.model.id}` }),
  updated_ms: row.updated_ms,
  source: row.source,
})

// The listing's optional durable_id (#12996); a service that predates it lists none.
const durableIdOf = (row: object): { readonly durable_id?: string } => {
  const value = Reflect.get(row, "durable_id")
  return typeof value === "string" && value !== "" ? { durable_id: value } : {}
}
