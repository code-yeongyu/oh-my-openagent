import { writeFileSync } from "node:fs"
import { join } from "node:path"
import type { DeviceRef, LocalRequest, Status } from "../../../src/local-api/protocol.ts"
import { compareVersions } from "../../../src/release/version.ts"
import { deliveryHandler } from "./fake-owner-deliveries.ts"
import { machineHandler } from "./fake-owner-machine.ts"
import { sessionHandler } from "./fake-owner-sessions.ts"
import { type Conn, eventOf, ok, type Outcome, type OwnerState, refuse } from "./fake-owner-state.ts"

// The requests the vendored client added that no omo test drives: this owner refuses them unsupported.
export const UNSERVED_REQUEST_TYPES: readonly string[] = [
  "control.hand_link.approvals.get",
  "control.hand_link.approvals.set",
  "control.hand_link.get",
  "control.hand_link.set",
  "control.remote_commands.get",
  "control.remote_commands.set",
  "hosted.attachment",
  "hosted.sessions",
  "machine.batch_part",
  "machine.cancel",
  "machine.credit",
  "machine.describe",
  "machine.events.subscribe",
  "machine.list",
  "machine.result_of",
  "owner.update_committed",
  "session.presenter_open",
  "session.presenter_send",
  "session.read_stored",
  "sessions.events.subscribe",
]

const setStatus = (state: OwnerState, status: Status): void => {
  state.status = status
  for (const conn of state.conns) if (conn.subscribed) conn.send(eventOf("status.changed", { status }))
}

const deviceStatus = (state: OwnerState, device: DeviceRef | null): Status => ({
  ...state.status,
  device,
  state: device === null ? "signed_out" : state.world.status.state,
  since_ms: state.now(),
})

export const dispatch = (state: OwnerState, conn: Conn, request: LocalRequest): Outcome => {
  state.log.push(request.type)
  const role = conn.client()?.name
  switch (request.type) {
    case "authenticate":
      return refuse("invalid_request", "already authenticated")
    case "status.get":
      return ok(state.status)
    case "status.subscribe":
      conn.subscribed = true
      return ok({}, () => conn.send(eventOf("status.changed", { status: state.status })))
    case "service.set_enabled": {
      writeFileSync(join(state.stateDir, "config.json"), JSON.stringify({ enabled: request.enabled }))
      const next: Status = {
        ...state.status,
        enabled: request.enabled,
        state: request.enabled ? state.world.status.state : "disabled",
        since_ms: state.now(),
      }
      return ok({ enabled: request.enabled }, () => setStatus(state, next))
    }
    case "refresher.register":
      state.refresher = { binary_path: request.binary_path, version: request.version }
      return ok()
    case "device.adopt":
      state.adoptions += 1
      return ok({ device: request.device }, () => setStatus(state, deviceStatus(state, request.device)))
    case "device.forget":
      return ok({}, () => setStatus(state, deviceStatus(state, null)))
    case "device.info":
      return ok({ device: state.status.device })
    case "endpoints.register":
      if (!("agent_dir" in request)) return refuse("unsupported", "this test owner registers agent dirs only")
      state.endpoints.add(request.agent_dir)
      return ok()
    case "endpoints.unregister":
      if (!("agent_dir" in request)) return refuse("unsupported", "this test owner registers agent dirs only")
      state.endpoints.delete(request.agent_dir)
      return ok()
    // docs/local-api.md: relay daemon 0.1.35 (#1266) added the list; an older service does not know the request type.
    case "endpoints.list":
      if (compareVersions(state.world.service_version, "0.1.35") < 0)
        return refuse("unknown_type", "this version defines no such request")
      return ok({ agent_dirs: [...state.endpoints].toSorted() })
    case "devices.list":
      // The account precondition the real owner applies (#14881): a device with no sign-in is refused the
      // vocabulary's signed-out answer, driven by the same world state the status handler reports.
      if (state.status.device === null) return refuse("signed_out", "this device is not signed in")
      return ok({ devices: state.world.devices })
    case "enforcement.report": {
      if (role !== "desktop") return refuse("forbidden", "only a desktop client reports enforcement")
      if (request.data_home !== conn.client()?.data_home)
        return refuse("forbidden", "a report names the home of its own connection")
      const { id: _id, type: _type, ...report } = request
      state.reports.push(report)
      return ok()
    }
    case "control.session_wake.get":
    case "control.session_wake.set": {
      if (role !== "desktop" && role !== "omo")
        return refuse("forbidden", "only the desktop and the CLI read or set the wake switch")
      if (request.type === "control.session_wake.set")
        state.sessionWake = {
          enabled: request.enabled === true,
          stored: request.enabled,
          changedAt: new Date(state.now()).toISOString(),
          overridden: state.sessionWake.overridden,
        }
      return ok(state.sessionWake)
    }
    case "control.attach.get":
    case "control.attach.set":
      if (role !== "desktop" && role !== "omo")
        return refuse("forbidden", "only the desktop and the CLI read or set the attach setting")
      if (request.type === "control.attach.set")
        state.attach = { attached: request.attached, changedAt: new Date(state.now()).toISOString() }
      return ok(state.attach)
    case "owner.shutdown_for_upgrade":
      if (role !== "installer") return refuse("forbidden", "only the installer stops the owner")
      return ok({}, () => void state.stop())
    case "sessions.list":
    case "session.attach":
    case "session.detach":
    case "session.command":
    case "session.command_part":
    case "session.read":
      return sessionHandler(state, conn, request)
    case "session.endpoints": {
      const endpoints = state.world.endpoints?.[request.device]
      const primary = request.primary === true ? state.world.primary?.[request.device] : undefined
      return endpoints === undefined
        ? refuse("unsupported", "that device names no engine endpoints")
        : ok({ endpoints: [...endpoints], ...(primary === undefined ? {} : { primary }) })
    }
    case "session.locate": {
      const located = state.world.located?.[request.device]
      if (located === undefined) return refuse("unsupported", "that device takes no locate probe")
      const key = located[request.engine_id]
      return key === undefined
        ? refuse("session_not_found", "no session of that device has that engine id")
        : ok({ device: request.device, key, session: `${request.device}.${key}` })
    }
    case "deliveries.serve":
    case "delivery.answer":
    case "delivery.held":
    case "delivery.pending":
    case "delivery.drained":
    case "peer.admitted":
      return deliveryHandler(state, conn, request)
    case "machine.batch":
      return machineHandler(state, conn, request)
    default:
      return refuse("unsupported", `this test owner does not serve ${request.type}`)
  }
}
