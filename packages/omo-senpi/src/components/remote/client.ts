import { lendConnection } from "./connection-of"
import { existsSync } from "node:fs"
import { resolveDeviceRow } from "@oh-my-opencode/thread-address-core"
import {
  deviceServiceEndpointPath,
  type DeviceService,
  type RemoteAttach,
  type Timers,
} from "@oh-my-opencode/device-service-core/device-service"
import { aliasMembers } from "./aliases"
import { attachMember, openAttachment } from "./attach-open"
import { nextActionFor, remoteFailure } from "./codes"
import { DEADLINES, withinDeadline } from "./deadlines"
import { createDeviceConnection, ok, type Outcome } from "./device-connection"
import { streamMembers } from "./follow"
import { deviceRefusal, resolveMember } from "./resolve"
import type { LocalSessions } from "./local-sessions"
import type { RemoteThreadSurface } from "../thread/remote/ports"
import type { ReopenedRow } from "../thread/remote/reopen-parked"
import { sessionMembers } from "./sessions"
import { createSessionsList } from "./sessions-list"
import type {
  DeviceRow,
  Opts,
  R,
  RemoteClient,
  RemoteClientDeps as RemoteClientDepsOver,
  RemoteFailure,
  RemoteSender,
  SessionsList,
  SessionsListFilter,
} from "./types"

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
  /** Opens a session another device parked, by its durable id (`thread/remote/reopen-parked.ts`). Injected like `localSessions`. */
  readonly reopenParked?: (remote: RemoteThreadSurface, device: string, durableId: string) => Promise<ReopenedRow>
  /** The public remote SDK owns a complete engine leg, independent of service enrollment. */
  readonly ownDevice?: boolean
}
export type { RemoteClient }
export { ok, type Outcome }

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
  /** Aborts when the client closes: state a member keeps per connection must not outlive the client (#14091). */
  readonly closed: AbortSignal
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
export function createRemoteClient(sender: RemoteSender, deps: RemoteClientDeps): RemoteClient {
  const devices = createDeviceConnection(deps)
  const { timers, stateDir, dial, connection, member, listDevices, devicesList } = devices
  let localLeg: Promise<LocalSessions> | undefined
  const localSessions = async (): Promise<LocalSessions | undefined> => {
    const load = deps.localSessions
    if (load === undefined) return undefined
    localLeg ??= load()
    return await localLeg
  }

  let built: RemoteClient | undefined
  const closing = new AbortController()
  const sessionsList = createSessionsList({ deps, timers, member, localSessions, listDevices })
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
    closed: closing.signal,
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
      ...streamMembers(core, (thread, opts) => openAttachment(core, thread, opts)),
    },
    attach: attachMember(core),
    aliases: aliasMembers(core),
    close: () => {
      closing.abort()
      devices.close()
    },
  }
  // The thread runtime's port rides this client's one connection (connection-of.ts). A connect failure is thrown as the
  // port's own connect throws it (the typed local-API error), and a closed client opens nothing again.
  lendConnection(built, {
    shared: async () => {
      if (closing.signal.aborted) throw new Error("The remote client is closed.")
      if (!existsSync(deviceServiceEndpointPath(stateDir)))
        throw new Error("The device service is not installed on this device.")
      return await connection()
    },
    dial: async () => {
      if (closing.signal.aborted) throw new Error("The remote client is closed.")
      return await dial()
    },
  })
  return built
}
