import { describe, expect, test } from "bun:test"
import { type DeviceService } from "@oh-my-opencode/device-service-core"
import { withCallDeadline } from "../../call-budget/call-deadline"
import type { RemoteThreadSurface } from "../remote/ports"
import { closingPorts } from "../remote/testing/closing-ports"
import { probeAcross } from "./probe"

const sessionsPort = closingPorts()

const THREAD_ID = "0195f0c2-1a2b-7c3d-8e4f-00000000b202"

describe("#16299 lookup_timeout fan-out starvation", () => {
  test("#given dev-slow hangs while dev-healthy settles just past the round-1 cap with the session key #when probeAcross runs #then dev-healthy is returned instead of lookup_timeout", async () => {
    let finishHealthy: (() => void) | undefined
    const service = {
      serviceVersion: "1.4.0",
      carriesWakeMark: true,
      takesSingleLocate: true,
      closed: new Promise(() => {}),
      locate: async (device: string): Promise<{ readonly key: string }> => {
        if (device === "dev-slow") return await new Promise<never>(() => {})
        await new Promise<void>((resolve) => {
          finishHealthy = resolve
          setTimeout(resolve, 35)
        })
        return { key: "key-healthy" }
      },
      close: () => {},
    } as unknown as DeviceService
    const port = sessionsPort({
      version: "5.1.99",
      connect: async () => ({ conn: service, owned: true }),
      lookupCapMs: 20,
    })
    const remote: RemoteThreadSurface = {
      client: {} as RemoteThreadSurface["client"],
      chain: { stamp: (rpc) => rpc },
      sessions: port,
    }
    const roster = [
      { device: "here", label: "here", online: true },
      { device: "dev-slow", label: "dev-slow", online: true },
      { device: "dev-healthy", label: "dev-healthy", online: true },
    ]

    const result = await probeAcross(remote, THREAD_ID, roster, "here")
    expect(finishHealthy).toBeDefined()
    expect(result).toMatchObject({
      kind: "ok",
      resolution: "probe",
      entry: { transport: { row: { device: "dev-healthy", session_id: "key-healthy" } } },
    })
  })

  test("#given dev-healthy answers found and another device answers unavailable #when probeAcross runs #then dev-healthy wins instead of returning undefined", async () => {
    const remote: RemoteThreadSurface = {
      client: {} as RemoteThreadSurface["client"],
      chain: { stamp: (rpc) => rpc },
      sessions: {
        canWake: async () => true,
        canLookup: async () => true,
        lookup: async (device: string) =>
          device === "dev-healthy" ? { kind: "found", key: "key-healthy" } : { kind: "unavailable" },
      } as unknown as RemoteThreadSurface["sessions"],
    }
    const roster = [
      { device: "here", label: "here", online: true },
      { device: "dev-old", label: "dev-old", online: true },
      { device: "dev-healthy", label: "dev-healthy", online: true },
    ]

    const result = await probeAcross(remote, THREAD_ID, roster, "here")
    expect(result).toMatchObject({
      kind: "ok",
      resolution: "probe",
      entry: { transport: { row: { device: "dev-healthy", session_id: "key-healthy" } } },
    })
  })

  test("#given an enclosing call budget shorter than lookupCapMs #when port.lookup runs against a hanging device #then it settles within the remaining call budget", async () => {
    const service = {
      serviceVersion: "1.4.0",
      carriesWakeMark: true,
      takesSingleLocate: true,
      closed: new Promise(() => {}),
      locate: () => new Promise<never>(() => {}),
      close: () => {},
    } as unknown as DeviceService
    const port = sessionsPort({
      version: "5.1.99",
      connect: async () => ({ conn: service, owned: true }),
      lookupCapMs: 5_000,
    })

    const lookup = port.lookup
    if (lookup === undefined) throw new Error("expected port.lookup to be defined")
    const started = performance.now()
    const answer = await withCallDeadline(Date.now() + 40, () => lookup("dev-slow", THREAD_ID))
    expect(answer).toEqual({ kind: "silent", reason: "lookup_timeout" })
    expect(performance.now() - started).toBeLessThan(1_000)
  })
})
