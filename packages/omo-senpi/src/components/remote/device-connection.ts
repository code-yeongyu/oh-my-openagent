import { existsSync } from "node:fs"
import { hostname } from "node:os"
import {
  connectDeviceService,
  deviceServiceEndpointPath,
  deviceServiceAbsence,
  deviceServiceStateDir,
  readBackgroundSetup,
  realTimers,
  type DeviceService,
  type DeviceRow as WireDeviceRow,
  type Timers,
} from "@oh-my-opencode/device-service-core/device-service"
import type { RemoteClientDeps } from "./client"
import { failureFromError, nextActionFor, remoteFailure } from "./codes"
import { BOUNDS, CONNECT_SLACK_MS, DEADLINES, withinDeadline } from "./deadlines"
import { thisDeviceRow } from "./this-device-row"
import type { DeviceRow, Opts, R, RemoteFailure } from "./types"

export type Outcome<T> = { readonly kind: "ok"; readonly value: T } | RemoteFailure
export const ok = <T>(value: T): Outcome<T> => ({ kind: "ok", value })

export type DeviceConnectionDeps = Pick<RemoteClientDeps, "version" | "stateDir" | "timers" | "connect">

/**
 * The remote client's one device-service connection and the device listing on it (#15576): what the client's members run
 * on (client.ts), and all the SDK root's devices.list needs. It imports no session member, so a listing reaches none of
 * the cross-device send path (sessions.ts, the relay transport, the thread control it drives).
 */
export type DeviceConnection = {
  readonly timers: Timers
  readonly stateDir: string
  /** Opens a new proven connection, as the shared one is opened; the caller owns it and closes it. */
  readonly dial: () => Promise<DeviceService>
  readonly connection: () => Promise<DeviceService>
  /** Runs `body` on the proven connection under the member's deadline; settles with data, never throws. */
  readonly member: <T>(
    opts: Opts | undefined,
    defaultMs: number,
    mutating: boolean,
    body: (svc: DeviceService) => Promise<Outcome<T>>,
    absent?: () => Outcome<T>,
  ) => R<T>
  readonly listDevices: (svc: DeviceService) => Promise<readonly DeviceRow[]>
  readonly devicesList: (opts?: Opts) => R<readonly DeviceRow[]>
  readonly close: () => void
}

const hostSlug = (): string =>
  hostname()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "this-device"

/** This device with no device service (B1): attachable locally, no machine operations, no host attach setting. */
export const localSelfRow = (): DeviceRow => ({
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

export function createDeviceConnection({
  connect = connectDeviceService,
  ...deps
}: DeviceConnectionDeps): DeviceConnection {
  const timers = deps.timers ?? realTimers
  const stateDir = deps.stateDir ?? deviceServiceStateDir()
  let service: Promise<DeviceService> | undefined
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
            "device_unavailable",
            "The device service is restarting; its endpoint is not up yet.",
            nextActionFor("device_unavailable"),
            { details: { phase: "connect", reason: "service_restarting" } },
          )
        : remoteFailure(
            "device_unavailable",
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
        "device_unavailable",
        "The device service did not complete its handshake.",
        nextActionFor("device_unavailable"),
        {
          details: { phase: "connect" },
        },
      )
    // Every failure before the member's own call (refused, reset, no socket, a bad proof) names the connect phase, so a
    // caller can tell a service that is not serving from a member that failed.
    if (outcome.kind === "error") return { ...outcome, details: { ...outcome.details, phase: "connect" } }
    return outcome
  }

  // A setup `omo login` handed to the background that failed is reported as such, with its code and next step (omo#15672).
  const notInstalled = (): RemoteFailure => {
    const setup = readBackgroundSetup(stateDir)
    return setup?.state === "setup_failed"
      ? remoteFailure(
          "device_unavailable",
          `Setting up the device service on this device failed: ${setup.message} (${[setup.code, setup.reason].filter(Boolean).join(", ")})`,
          setup.next,
          { details: { reason: "service_setup_failed", setup } },
        )
      : remoteFailure(
          "device_unavailable",
          "The device service is not installed on this device.",
          nextActionFor("device_unavailable"),
          { details: { reason: "service_not_installed" } },
        )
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
      if (svc === "not_installed") return absent?.() ?? notInstalled()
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

  return {
    timers,
    stateDir,
    dial,
    connection,
    member,
    listDevices,
    devicesList,
    close: () => {
      const open = service
      service = undefined
      void open?.then(
        (svc) => svc.close(),
        () => undefined,
      )
    },
  }
}
