import { lendConnection } from "./connection-of"
import { existsSync } from "node:fs"
import {
  deviceListing,
  mergeRows,
  resolveDevice,
  resolveDeviceRow,
  rowKey,
  rowName,
} from "@oh-my-opencode/thread-address-core"
import { hostname } from "node:os"
import {
  connectDeviceService,
  deviceServiceEndpointPath,
  deviceServiceAbsence,
  deviceServiceStateDir,
  realTimers,
  type DeviceService,
  type DeviceRow as WireDeviceRow,
  type RemoteAttach,
  type ListingRow,
  type Timers,
} from "@oh-my-opencode/device-service-core/device-service"
import { aliasMembers } from "./aliases"
import { attachMember } from "./attach"
import { failureFromError, nextActionFor, remoteFailure } from "./codes"
import { BOUNDS, CONNECT_SLACK_MS, DEADLINES, withinDeadline } from "./deadlines"
import { streamMembers } from "./follow"
import { deviceRefusal, resolveMember } from "./resolve"
import type { createRelayTransport } from "../thread/remote/relay-transport"
import type { relaySessions } from "../thread/control/relay-sessions"
import type { LocalSessions } from "./local-sessions"
import { handleOf } from "./seams"
import { sessionMembers } from "./sessions"
import { thisDeviceRow } from "./this-device-row"
import type {
  DeviceRow,
  Opts,
  R,
  RemoteClient,
  RemoteClientDeps as RemoteClientDepsOver,
  RemoteFailure,
  RemoteSender,
  SessionRow,
  SessionsList,
  SessionsListFilter,
} from "./types"
import { unknownDevice } from "./unknown-device"

/** The client's deps over the device service SDK's own connection and attach (types.ts `RemoteClientDeps`). */
export type RemoteClientDeps = RemoteClientDepsOver<DeviceService, RemoteAttach> & {
  /**
   * This device's own operator endpoint (`local-sessions.ts` `createLocalSessions`), where its sessions are listed, opened
   * and driven (#13787). It opens sockets, so a caller outside `omo remote`'s local-only graph (#13440) injects it, and
   * may load it lazily: it is loaded once, on the first member that needs it. Absent, sessions.list names this device
   * unanswered (its sessions are missing from the listing, as when its host does not answer), and every other session
   * member on this device answers `unsupported{feature:"local_sessions"}`.
   */
  readonly localSessions?: () => Promise<LocalSessions>
  /**
   * The relay transport sessions.send delivers through to a session on another device. A caller that sends injects it, so
   * a caller that never sends (the SDK root's devices.*) carries none of the send path. Absent, sessions.send to another
   * device answers `unsupported{feature:"relay_transport"}`.
   */
  readonly relayTransport?: typeof createRelayTransport
  /**
   * The relay session host and relay control sessions.open and the session controls (interrupt, close, model, name, read
   * state) reach a session on another device through. A caller that drives sessions there injects them, so a caller that
   * never does (the SDK root's devices.*) carries none of the control path. Absent, those members answer
   * `unsupported{feature:"relay_sessions"}` for a session on another device.
   */
  readonly relaySessions?: typeof relaySessions
}
export type { RemoteClient }

export type Outcome<T> = { readonly kind: "ok"; readonly value: T } | RemoteFailure
export const ok = <T>(value: T): Outcome<T> => ({ kind: "ok", value })

/** What every member module is built from: the client's sender, clock, deps, connection and member runner. */
export type ClientCore = {
  readonly sender: RemoteSender
  readonly timers: Timers
  readonly deps: RemoteClientDeps
  /** Opens a new proven connection, as the client's own is opened; the caller owns it and closes it. */
  readonly dial: () => Promise<DeviceService>
  /** Runs `body` on the proven connection under the member's deadline; settles with data, never throws. */
  readonly member: <T>(
    opts: Opts | undefined,
    defaultMs: number,
    mutating: boolean,
    body: (svc: DeviceService) => Promise<Outcome<T>>,
    absent?: () => Outcome<T>,
  ) => R<T>
  readonly sessionsList: (filter?: SessionsListFilter, opts?: Opts) => R<SessionsList>
  readonly devicesList: (opts?: Opts) => R<readonly DeviceRow[]>
  /**
   * The client these members belong to, for the thread bodies a member runs (they read the account through a client):
   * valid once the client is built, which is before any member can be called.
   */
  readonly self: () => RemoteClient
  /** This device's operator endpoint leg (RemoteClientDeps.localSessions), loaded once; undefined when not injected. */
  readonly localSessions: () => Promise<LocalSessions | undefined>
  /** Runs `release` when the client closes: state a member keeps per connection must not outlive the client (#14091). */
  readonly onClose: (release: () => void) => void
}

const hostSlug = (): string =>
  hostname()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "this-device"

/** This device with no device service (B1): attachable locally, no machine operations, no host attach setting. */
const localSelfRow = (): DeviceRow => ({
  id: "local",
  name: hostSlug(),
  kind: "local",
  platform: process.platform,
  online: true,
  last_seen_ms: null,
  self: true,
  caps: { attach: true, machine: false, control: false },
})

// A listed device's capabilities are not on its row: attach goes through the device service, machine operations are not
// in this core, and a peer's host attach setting is not listed.
const deviceRow = (row: WireDeviceRow): DeviceRow => ({
  id: row.device,
  name: row.label,
  kind: row.kind,
  platform: row.platform,
  online: row.online,
  last_seen_ms: row.last_seen_ms,
  caps: { attach: true, machine: false, control: false },
})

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
function named(row: SessionRow): SessionRow {
  const { name, unnamed } = rowName({ name: row.title, folder: row.project })
  return unnamed ? { ...row, name, unnamed: true } : row
}

const controlUnsupported = (): RemoteFailure =>
  remoteFailure(
    "unsupported",
    "The device service on this device does not have remote control yet.",
    nextActionFor("unsupported"),
    { details: { feature: "control" } },
  )

// Two causes, two answers: this build carries no wake switch at all (no service update enables it), or the device
// service is older than the release that carries it (updating does).
const wakeUnsupported = (svc: DeviceService): RemoteFailure =>
  svc.wakeMarkMinimum === null
    ? remoteFailure("unsupported", "This build of omo does not carry the wake switch yet.", "Update omo, then retry.", {
        details: { feature: "wake", reason: "not_in_build" },
      })
    : remoteFailure(
        "unsupported",
        "The device service on this device cannot wake sessions for other devices yet.",
        nextActionFor("unsupported"),
        { details: { feature: "wake", reason: "service_too_old" } },
      )

const notPerson = (member: string): RemoteFailure =>
  remoteFailure(
    "sender_not_allowed",
    `${member} changes the device service; only a person's client may call it.`,
    `Call ${member} on a person client.`,
  )

/**
 * The one remote client (design v8-core r2, layer L2): ONE device-service connection, role `omo`, opened on the first
 * member that needs it and rebuilt after it closes. Every member settles with data under its deadline (deadlines.ts);
 * none throws. `sender` is fixed here, never taken from a member's parameters.
 */
export function createRemoteClient(
  sender: RemoteSender,
  { connect = connectDeviceService, ...deps }: RemoteClientDeps,
): RemoteClient {
  const timers = deps.timers ?? realTimers
  const stateDir = deps.stateDir ?? deviceServiceStateDir()
  let service: Promise<DeviceService> | undefined
  let localLeg: Promise<LocalSessions> | undefined
  const localSessions = async (): Promise<LocalSessions | undefined> => {
    const load = deps.localSessions
    if (load === undefined) return undefined
    localLeg ??= load()
    return await localLeg
  }
  const dial = (): Promise<DeviceService> => connect({ version: deps.version, stateDir, timers })
  const connection = (): Promise<DeviceService> => {
    if (service !== undefined) return service
    const opening = dial().then(
      (connected) => {
        void connected.closed.then(() => {
          if (service === opening) service = undefined
        })
        return connected
      },
      (error: unknown) => {
        if (service === opening) service = undefined
        throw error
      },
    )
    service = opening
    return opening
  }

  // A cold connect is bounded by the handshake plus CONNECT_SLACK_MS before the member's own clock starts.
  const connected = async (opts: Opts | undefined): Promise<Outcome<DeviceService> | "not_installed"> => {
    if (!existsSync(deviceServiceEndpointPath(stateDir))) {
      // A signed-in device with no endpoint is a service not serving right now, never "not installed" (#14172): retryable
      // while it restarts or updates, and a service to start when nothing holds its state.
      const absence = deviceServiceAbsence(stateDir, timers.now())
      if (absence === "not_installed") return "not_installed"
      return absence === "restarting"
        ? remoteFailure(
            "host_unavailable",
            "The device service is restarting; its endpoint is not up yet.",
            nextActionFor("host_unavailable"),
            { details: { phase: "connect", reason: "service_restarting" } },
          )
        : remoteFailure(
            "host_unavailable",
            "The device service is set up on this device but not running.",
            "Start the device service (omo remote bootstrap), then retry.",
            { details: { phase: "connect", reason: "service_not_running" } },
          )
    }
    const outcome = await withinDeadline(
      timers,
      opts?.signal === undefined ? undefined : { signal: opts.signal },
      BOUNDS.handshake + CONNECT_SLACK_MS,
      false,
      async () => ok(await connection()),
    )
    if (outcome.kind === "error" && outcome.code === "timeout")
      return remoteFailure(
        "host_unavailable",
        "The device service did not complete its handshake.",
        nextActionFor("host_unavailable"),
        {
          details: { phase: "connect" },
        },
      )
    // Every failure before the member's own call (refused, reset, no socket, a bad proof) names the connect phase, so a
    // caller can tell a service that is not serving from a member that failed.
    if (outcome.kind === "error") return { ...outcome, details: { ...outcome.details, phase: "connect" } }
    return outcome
  }

  const member = async <T>(
    opts: Opts | undefined,
    defaultMs: number,
    mutating: boolean,
    body: (svc: DeviceService) => Promise<Outcome<T>>,
    absent?: () => Outcome<T>,
  ): R<T> => {
    try {
      const svc = await connected(opts)
      if (svc === "not_installed")
        return (
          absent?.() ??
          remoteFailure(
            "host_unavailable",
            "The device service is not installed on this device.",
            nextActionFor("host_unavailable"),
            {
              details: { reason: "service_not_installed" },
            },
          )
        )
      if (svc.kind === "error") return svc
      return await withinDeadline(timers, opts, defaultMs, mutating, () => body(svc.value))
    } catch (error) {
      return failureFromError(error, mutating)
    }
  }

  const listDevices = async (svc: DeviceService): Promise<readonly DeviceRow[]> => {
    const [rows, self, status] = await Promise.all([svc.devices(), svc.thisDevice(), svc.status()])
    const listed = rows.map(deviceRow)
    if (self === null) return [localSelfRow(), ...listed]
    const own = listed.find((row) => row.id === self.id)
    const selfRow = thisDeviceRow(self, own, status, timers.now(), svc.capabilities.includes("control"))
    return [selfRow, ...listed.filter((row) => row.id !== self.id)]
  }

  const devicesList = (opts?: Opts): R<readonly DeviceRow[]> =>
    member(
      opts,
      DEADLINES.devices,
      false,
      async (svc) => ok(await listDevices(svc)),
      () => ok([localSelfRow()]),
    )

  /**
   * This device's own sessions, under a bound of their own that ends before the listing's (#13787 review L1): a host that
   * takes list_sessions and never answers leaves this device unanswered, never the whole listing a timeout.
   */
  const localRowsBefore = async (end: number, self: DeviceRow): Promise<readonly SessionRow[] | undefined> => {
    const ms = Math.max(0, Math.min(DEADLINES.sessionsListLocal, end - timers.now() - 1))
    const answered = await withinDeadline(timers, undefined, ms, false, async () => {
      const leg = await localSessions()
      return ok(leg === undefined ? undefined : await leg.rows(self))
    })
    return answered.kind === "ok" ? answered.value : undefined
  }

  // Design section 6's order, as thread_list runs it: read -> identity -> merge -> name -> state -> filter. Nothing is capped.
  const sessionsList = (filter?: SessionsListFilter, opts?: Opts): R<SessionsList> =>
    member(opts, DEADLINES.sessionsList, false, async (svc) => {
      // The listing's own deadline, whose clock member starts as this body does.
      const end = timers.now() + (opts?.deadlineMs ?? DEADLINES.sessionsList)
      // A device filter is resolved before the listing is read, within this one call (the CLI's one-call budget).
      const roster = filter?.device === undefined ? undefined : await listDevices(svc)
      const device =
        roster === undefined || filter?.device === undefined ? filter?.device : deviceFilter(roster, filter.device)
      if (typeof device === "object") return device
      const [listing, devices] = await Promise.all([
        svc.sessions({
          ...(device === undefined ? {} : { device }),
          ...(filter?.project === undefined ? {} : { project: filter.project }),
          ...(filter?.state === undefined ? {} : { state: filter.state }),
        }),
        roster ?? listDevices(svc),
      ])
      const byId = new Map(devices.map((row) => [row.id, row]))
      const unknown = unknownDevice(device, byId, listing)
      if (unknown !== undefined) return unknown
      const deviceOf = (id: string): DeviceRow => byId.get(id) ?? listingNamedDevice(id)
      // This device's own sessions come from its own operator endpoint (#13787): the service's listing does not carry
      // the asking device's sessions.
      const self = devices.find((row) => row.self === true && row.kind !== "local")
      const local =
        self === undefined || (device !== undefined && device !== self.id) ? [] : await localRowsBefore(end, self)
      // One thread, one row: this device's rows from its own endpoint, and a listing row whose thread this device already
      // lists is not listed again. A listing row of this device that its endpoint does not list stays: with no operator
      // endpoint running here (or one that did not answer) it is the only row of that session.
      const merged = mergeRows(
        (local ?? []).map((row) => ({ key: row.durable_id ?? row.thread, device: row.device.id, row })),
        listing.rows.map((row) => ({
          key: rowKey({ device: row.device, session_id: row.session_id, ...durableIdOf(row) }),
          device: row.device,
          row: sessionRow(row, deviceOf(row.device)),
        })),
        null,
      )
      // A device that missed the round, or whose answer was cut short, lists cached rows at most: the core's one rule.
      const round = {
        // This device's own host did not answer: its sessions are missing from this listing.
        incomplete: [...listing.incomplete, ...(self !== undefined && local === undefined ? [self.id] : [])],
        states: listing.devices,
      }
      const unanswered = [...new Set([...Object.keys(listing.devices), ...round.incomplete])]
        .filter((id) => deviceListing(id, round, []) === "incomplete")
        .map(deviceOf)
      // Only a real name is an address, so a name filter never matches a fallback.
      const wanted = filter?.name?.toLowerCase()
      const rows = merged
        .map((entry) => named(entry.row))
        .filter((row) => filter?.state === undefined || row.state === filter.state)
        .filter((row) => filter?.project === undefined || row.project === filter.project)
        .filter(
          (row) =>
            (filter?.archived === undefined || row.archived === filter.archived) &&
            (wanted === undefined || (row.unnamed !== true && row.name.toLowerCase() === wanted)),
        )
      return ok({ revision: listing.revision, rows, unanswered })
    })

  let built: RemoteClient | undefined
  let closed = false
  const releases: (() => void)[] = []
  const onClose = (release: () => void): void => {
    releases.push(release)
  }
  const self = (): RemoteClient => {
    if (built === undefined) throw new Error("the remote client was used before it was built")
    return built
  }
  const core: ClientCore = {
    sender,
    timers,
    deps,
    dial,
    member,
    sessionsList,
    devicesList,
    localSessions,
    self,
    onClose,
  }

  built = {
    service: {
      info: (opts) =>
        member(opts, DEADLINES.service, false, async (svc) =>
          ok({ service_version: svc.serviceVersion, capabilities: svc.capabilities }),
        ),
      // One call answers both: the state and the version of the service that reported it.
      status: (opts) =>
        member(opts, DEADLINES.service, false, async (svc) =>
          ok({ ...(await svc.status()), service_version: svc.serviceVersion }),
        ),
      setEnabled: async (on, opts) =>
        sender.kind !== "person"
          ? notPerson("service.setEnabled")
          : member(opts, DEADLINES.service, true, async (svc) => ok({ enabled: await svc.setEnabled(on) })),
      control: (opts) =>
        member(opts, DEADLINES.service, false, async (svc) =>
          svc.capabilities.includes("control") ? ok(await svc.attachControl()) : controlUnsupported(),
        ),
      setControl: async (on, opts) =>
        sender.kind !== "person"
          ? notPerson("service.setControl")
          : member(opts, DEADLINES.service, true, async (svc) =>
              svc.capabilities.includes("control") ? ok(await svc.setAttachControl(on)) : controlUnsupported(),
            ),
      // The bootstrap installs and connects the service itself, so it holds no connection of this client. Its caller is
      // a person or the internal bootstrap entry's service client (B4).
      bootstrap: async (setup, opts) => {
        if (sender.kind !== "person" && sender.kind !== "service") return notPerson("service.bootstrap")
        const run = deps.bootstrap
        if (run === undefined)
          return remoteFailure(
            "unsupported",
            "This client was built without the device service bootstrap.",
            "Call service.bootstrap on the client the bootstrap entry builds.",
            { details: { feature: "bootstrap" } },
          )
        return await withinDeadline(timers, opts, DEADLINES.bootstrap, true, async () => ok(await run(setup)))
      },
      // The gate is this connection's own service version (A7R-11), never a capability word.
      wake: (opts) =>
        member(opts, DEADLINES.service, false, async (svc) =>
          svc.carriesWakeMark ? ok(await svc.sessionWake()) : wakeUnsupported(svc),
        ),
      setWake: async (on, opts) =>
        sender.kind !== "person"
          ? notPerson("service.setWake")
          : member(opts, DEADLINES.service, true, async (svc) =>
              svc.carriesWakeMark ? ok(await svc.setSessionWake(on)) : wakeUnsupported(svc),
            ),
    },
    devices: {
      list: devicesList,
      // The address core's one device resolver over the roster: exact id, `here`, name, then a unique id prefix of six
      // or more; a shared name or prefix answers ambiguous_target with the candidates, nothing answers not_found.
      resolve: async (idOrName, opts) => {
        const listed = await devicesList(opts)
        if (listed.kind === "error") return listed
        const resolved = resolveDeviceRow(listed.value, idOrName)
        return resolved.kind === "ok" ? ok(resolved.row) : deviceRefusal(resolved.refusal)
      },
    },
    sessions: {
      list: sessionsList,
      resolve: resolveMember(core),
      ...sessionMembers(core),
      ...streamMembers(core),
    },
    attach: attachMember(core),
    aliases: aliasMembers(core),
    close: () => {
      closed = true
      for (const release of releases.splice(0)) release()
      const open = service
      service = undefined
      void open?.then(
        (svc) => svc.close(),
        () => undefined,
      )
    },
  }
  // The thread runtime's port rides this client's one connection (connection-of.ts). A connect failure is thrown as the
  // port's own connect throws it (the typed local-API error), and a closed client opens nothing again.
  lendConnection(built, {
    shared: async () => {
      if (closed) throw new Error("The remote client is closed.")
      if (!existsSync(deviceServiceEndpointPath(stateDir)))
        throw new Error("The device service is not installed on this device.")
      return await connection()
    },
    dial: async () => {
      if (closed) throw new Error("The remote client is closed.")
      return await dial()
    },
  })
  return built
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
