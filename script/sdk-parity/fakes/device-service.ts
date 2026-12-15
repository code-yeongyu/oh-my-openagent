import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  fakeClock,
  type FakeClock,
} from "../../../packages/device-service-core/test/local-api/conformance/fake-clock.ts"
import {
  type FakeOwner,
  startFakeOwner,
} from "../../../packages/device-service-core/test/local-api/conformance/fake-owner.ts"
import { refuse } from "../../../packages/device-service-core/test/local-api/conformance/fake-owner-state.ts"
import { defaultWorld } from "../../../packages/device-service-core/test/local-api/conformance/world.ts"
import type { Recorder } from "./recorder"

// The device service that devices.list reads since train 14 (omo#14881: the remote module's listing): device-service-core's
// own conformance owner in a short temp state dir, so its socket path stays under the platform limit. The listing has no
// injectable port but the clock, so the owner's answered requests are the trace, recorded as port `deviceService` with
// the request's type as the operation. The scenario's given state picks the service: `running` (the default world),
// `absent` (no owner: the state dir holds no socket), `silent` (the owner never completes its handshake; the call ends
// at the clock's deadline) or `signed_out` (the owner refuses the listing with the local API's signed_out, through its
// intercept: the device service holds no sign-in, a declared answer of devices.list since omo#14881). A given `status` is
// the state the running owner reports in its status (default the world's `connected`).

export type DeviceServiceState = "running" | "absent" | "silent" | "signed_out"

export type DeviceServiceFake = {
  readonly stateDir: string
  readonly clock: FakeClock
  readonly start: () => Promise<void>
  readonly stop: () => Promise<void>
}

const withStatus = (world: ReturnType<typeof defaultWorld>, state: unknown): ReturnType<typeof defaultWorld> =>
  typeof state === "string"
    ? { ...world, status: { ...world.status, state: state as typeof world.status.state } }
    : world

// #16192: the topic rows' own requests, recorded as their operations: a send's machine.batch, and the device.info a
// subscription proves the service with (on the subscribe row only, where no other call reads it).
const topicOp = (row: string, type: string): string | undefined =>
  row === "deviceService.topics.send" && type === "machine.batch"
    ? "service.topics.send"
    : row === "deviceService.topics.subscribe" && type === "device.info"
      ? "service.topics.subscribe"
      : undefined

export function deviceServicePort(recorder: Recorder, needed: boolean, row = ""): DeviceServiceFake {
  const stateDir = mkdtempSync(join(tmpdir(), "la-"))
  const clock = fakeClock()
  const service = (recorder.given("deviceService")["service"] ?? "running") as DeviceServiceState
  let owner: FakeOwner | undefined
  return {
    stateDir,
    clock,
    start: async () => {
      if (!needed || service === "absent" || owner !== undefined) return
      owner = await startFakeOwner({
        stateDir,
        world: {
          ...withStatus(defaultWorld(), recorder.given("deviceService")["status"]),
          machine: { devices: ["dev-peer-1"] },
        },
        now: clock.now,
        intercept: (_state, _conn, request) => {
          if (request.type === "endpoints.unregister" && "agent_dir" in request)
            recorder.record("deviceService", request.type, { agentDir: request.agent_dir })
          return service === "signed_out" && request.type === "devices.list"
            ? refuse("signed_out", "this device service holds no sign-in")
            : undefined
        },
        ...(service === "silent"
          ? {
              mode: "silent-handshake" as const,
              // The owner keeps its welcome back; the client's deadline then passes on the fake clock at once.
              onWithheld: () => clock.advance(60_000),
            }
          : {}),
        // Reads of the connection's own state (device.info, status) carry no operation of the table and pass unrecorded.
        onRequest: (type) => {
          if (type === "devices.list" || type === "endpoints.list") recorder.record("deviceService", type)
          const elapsed = recorder.given("deviceService")["advance_on_request_ms"]
          if (type === "endpoints.list" && typeof elapsed === "number") clock.advance(elapsed)
          const op = topicOp(row, type)
          if (op !== undefined) recorder.record("deviceService", op)
          // A subscription runs until its caller stops it: once the service is proven, the clock moves so a scenario's
          // abort (its after_ms) reaches the caller's signal.
          if (op === "service.topics.subscribe") clock.advance(1)
        },
      })
      const endpoints = recorder.given("deviceService")["endpoints"]
      if (Array.isArray(endpoints))
        for (const endpoint of endpoints) if (typeof endpoint === "string") owner.state.endpoints.add(endpoint)
      if (owner.connections() !== 0) throw new Error("the device service fake started with a connection open")
    },
    stop: async () => {
      await owner?.stop()
      owner = undefined
      rmSync(stateDir, { recursive: true, force: true })
    },
  }
}
