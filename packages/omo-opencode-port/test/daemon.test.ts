// given / when / then
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { findDevice, loadRegistry, registryPath, saveRegistry, upsertDevice, type DeviceRecord } from "../src/daemon/registry.ts"
import { ackDelivery, enqueueDelivery, listDeliveries, pendingCount } from "../src/daemon/queue.ts"
import { buildMagicPacket, wakeDevice, type WakeRunner } from "../src/daemon/wake.ts"
import { startDeviceDaemon, type DeviceDaemonHandle } from "../src/daemon/server.ts"

const ENROLLED_AT = "2026-01-01T00:00:00.000Z"

function device(deviceID: string, extra: Partial<DeviceRecord> = {}): DeviceRecord {
  return { deviceID, enrolledAt: ENROLLED_AT, ...extra }
}

describe("daemon registry", () => {
  let agentDir = ""

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-daemon-registry-"))
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  test("#given no registry file #when loadRegistry runs #then empty list", () => {
    expect(loadRegistry(agentDir)).toEqual([])
  })

  test("#given two devices #when saved and loaded #then round-trip equality and mode 0600", () => {
    // given
    const devices = [
      device("device-alpha-1234", { name: "Alpha", host: "alpha.local", pubkey: "pub-alpha" }),
      device("device-beta-5678", { lastSeenAt: "2026-01-02T00:00:00.000Z" }),
    ]

    // when
    saveRegistry(agentDir, devices)

    // then
    expect(loadRegistry(agentDir)).toEqual(devices)
    expect(statSync(registryPath(agentDir)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(registryPath(agentDir), "utf8"))).toEqual(devices)
  })

  test("#given a stored device #when upserted again #then fields merge, enrolledAt preserved, count unchanged", () => {
    // given
    upsertDevice(agentDir, device("device-alpha-1234", { name: "Alpha" }))

    // when
    const updated = upsertDevice(agentDir, { deviceID: "device-alpha-1234", enrolledAt: ENROLLED_AT, host: "new.local" })

    // then
    expect(updated).toEqual([device("device-alpha-1234", { name: "Alpha", host: "new.local" })])
    expect(loadRegistry(agentDir)).toEqual(updated)
  })

  test("#given stored devices #when findDevice uses exact, unique prefix, short prefix, and ambiguous prefix #then exact wins and prefix rules hold", () => {
    // given
    saveRegistry(agentDir, [
      device("dev1"),
      device("device-alpha-1234"),
      device("device-alpha-9999"),
      device("device-beta-5678"),
    ])

    // when / then exact (even under 6 chars) beats prefix lookup
    expect(findDevice(agentDir, "dev1")?.deviceID).toBe("dev1")
    expect(findDevice(agentDir, "device-alpha-1234")?.deviceID).toBe("device-alpha-1234")
    // unique prefix of at least 6 chars resolves
    expect(findDevice(agentDir, "device-bet")?.deviceID).toBe("device-beta-5678")
    // short non-exact prefix never resolves
    expect(findDevice(agentDir, "dev")?.deviceID).toBeUndefined()
    expect(findDevice(agentDir, "device-")?.deviceID).toBeUndefined()
    // ambiguous prefix (two alpha devices) does not guess
    expect(findDevice(agentDir, "device-alpha")?.deviceID).toBeUndefined()
    expect(findDevice(agentDir, "no-such-device")?.deviceID).toBeUndefined()
  })
})

describe("daemon queue", () => {
  let agentDir = ""

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-daemon-queue-"))
  })

  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true })
  })

  test("#given envelopes for two devices plus one untargeted #when enqueued #then ids returned, files 0600, list/filter/count agree", () => {
    // given / when
    const idAlpha = enqueueDelivery(agentDir, { toDevice: "device-alpha-1234", kind: "session.command", body: { text: "hi" } })
    const idBeta = enqueueDelivery(agentDir, { toDevice: "device-beta-5678", kind: "session.command" })
    const idBroadcast = enqueueDelivery(agentDir, { kind: "broadcast" })

    // then file layout and mode
    for (const id of [idAlpha, idBeta, idBroadcast]) {
      expect(id).toMatch(/^[0-9a-f-]{36}$/)
      const path = join(agentDir, "relay-queue", "queue", `${id}.json`)
      expect(existsSync(path)).toBe(true)
      expect(statSync(path).mode & 0o777).toBe(0o600)
    }
    expect(JSON.parse(readFileSync(join(agentDir, "relay-queue", "queue", `${idAlpha}.json`), "utf8"))).toEqual({
      toDevice: "device-alpha-1234",
      kind: "session.command",
      body: { text: "hi" },
    })

    // then unfiltered list holds all three; device filter is strict (untargeted excluded)
    expect(listDeliveries(agentDir).map((d) => d.id).sort()).toEqual([idAlpha, idBeta, idBroadcast].sort())
    expect(listDeliveries(agentDir, "device-alpha-1234")).toEqual([
      { id: idAlpha, envelope: { toDevice: "device-alpha-1234", kind: "session.command", body: { text: "hi" } } },
    ])
    expect(listDeliveries(agentDir, "device-beta-5678").map((d) => d.id)).toEqual([idBeta])
    expect(pendingCount(agentDir)).toBe(3)
    expect(pendingCount(agentDir, "device-alpha-1234")).toBe(1)
    expect(pendingCount(agentDir, "device-missing")).toBe(0)
  })

  test("#given a pending delivery #when acked #then file moves to queue/acked, pending drops, second ack and traversal ids refuse", () => {
    // given
    const id = enqueueDelivery(agentDir, { toDevice: "device-alpha-1234", body: "payload" })
    const pendingPath = join(agentDir, "relay-queue", "queue", `${id}.json`)
    const ackedPath = join(agentDir, "relay-queue", "queue", "acked", `${id}.json`)
    expect(existsSync(pendingPath)).toBe(true)

    // when
    expect(ackDelivery(agentDir, id)).toBe(true)

    // then moved, not deleted, and no longer pending
    expect(existsSync(pendingPath)).toBe(false)
    expect(existsSync(ackedPath)).toBe(true)
    expect(JSON.parse(readFileSync(ackedPath, "utf8"))).toEqual({ toDevice: "device-alpha-1234", body: "payload" })
    expect(listDeliveries(agentDir)).toEqual([])
    expect(ackDelivery(agentDir, id)).toBe(false)
    expect(ackDelivery(agentDir, "../devices")).toBe(false)
    expect(ackDelivery(agentDir, "no-such-id")).toBe(false)
  })

  test("#given a non-object envelope #when enqueued #then throws", () => {
    expect(() => enqueueDelivery(agentDir, [] as unknown as Record<string, unknown>)).toThrow("envelope must be an object")
  })
})

describe("daemon wake", () => {
  test("#given a fake runner #when wakeDevice via systemd (default unit) #then exact systemctl argv captured", async () => {
    // given
    const calls: Array<{ command: string; args: string[] }> = []
    const runner: WakeRunner = (command, args) => {
      calls.push({ command, args })
      return { status: 0, stdout: "", stderr: "" }
    }

    // when
    const result = await wakeDevice({ via: "systemd", runner })

    // then
    expect(result.ok).toBe(true)
    expect(calls).toEqual([{ command: "systemctl", args: ["--user", "start", "omo-port-session-host.service"] }])
  })

  test("#given a fake runner #when wakeDevice via systemd with a custom unit #then that unit is the argv tail", async () => {
    const calls: Array<{ command: string; args: string[] }> = []
    const runner: WakeRunner = (command, args) => {
      calls.push({ command, args })
      return { status: 0, stdout: "", stderr: "" }
    }

    const result = await wakeDevice({ via: "systemd", unit: "my-host.service", runner })

    expect(result.ok).toBe(true)
    expect(calls).toEqual([{ command: "systemctl", args: ["--user", "start", "my-host.service"] }])
  })

  test("#given a fake runner #when wakeDevice via ssh #then exact ssh argv with fixed remote systemctl command", async () => {
    // given
    const calls: Array<{ command: string; args: string[] }> = []
    const runner: WakeRunner = (command, args) => {
      calls.push({ command, args })
      return { status: 0, stdout: "", stderr: "" }
    }

    // when
    const result = await wakeDevice({ via: "ssh", host: "user@host.example", runner })

    // then
    expect(result.ok).toBe(true)
    expect(calls).toEqual([
      { command: "ssh", args: ["user@host.example", "systemctl", "--user", "start", "omo-port-session-host.service"] },
    ])
  })

  test("#given a failing runner #when wakeDevice via systemd #then ok:false with exit status and stderr in detail, no throw", async () => {
    const runner: WakeRunner = () => ({ status: 3, stdout: "", stderr: "unit not found\n" })

    const result = await wakeDevice({ via: "systemd", runner })

    expect(result.ok).toBe(false)
    expect(result.detail).toContain("exited 3")
    expect(result.detail).toContain("unit not found")
  })

  test("#given option-injection shaped host/unit #when wakeDevice #then refused before any runner call", async () => {
    const calls: string[] = []
    const runner: WakeRunner = (command) => {
      calls.push(command)
      return { status: 0, stdout: "", stderr: "" }
    }

    expect((await wakeDevice({ via: "ssh", host: "-oProxyCommand=evil", runner })).ok).toBe(false)
    expect((await wakeDevice({ via: "systemd", unit: "--all", runner })).ok).toBe(false)
    expect((await wakeDevice({ via: "ssh", runner })).ok).toBe(false)
    expect(calls).toEqual([])
  })

  test("#given a fake sendFn #when wakeDevice via wol #then 102-byte magic packet to broadcast port 9", async () => {
    // given
    const sent: Array<{ packet: Buffer; port: number; address: string }> = []
    const sendFn = (packet: Buffer, port: number, address: string): void => {
      sent.push({ packet, port, address })
    }

    // when
    const result = await wakeDevice({ via: "wol", mac: "AA:BB:CC:DD:EE:FF", sendFn })

    // then
    expect(result.ok).toBe(true)
    expect(sent).toHaveLength(1)
    const packet = sent[0]?.packet ?? Buffer.alloc(0)
    expect(packet.length).toBe(102)
    expect([...packet.subarray(0, 6)]).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
    expect([...packet.subarray(6, 12)]).toEqual([0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff])
    expect(packet.subarray(96, 102).equals(packet.subarray(6, 12))).toBe(true)
    expect(sent[0]?.port).toBe(9)
    expect(sent[0]?.address).toBe("255.255.255.255")
    expect(buildMagicPacket("aa-bb-cc-dd-ee-ff").equals(packet)).toBe(true)
  })

  test("#given an invalid MAC #when wakeDevice via wol #then ok:false and sendFn never called", async () => {
    let called = false
    const sendFn = (): void => {
      called = true
    }

    const result = await wakeDevice({ via: "wol", mac: "not-a-mac", sendFn })

    expect(result.ok).toBe(false)
    expect(called).toBe(false)
    expect(() => buildMagicPacket("not-a-mac")).toThrow("invalid MAC address")
  })
})

describe("daemon server (real HTTP on ephemeral loopback port)", () => {
  let agentDir = ""
  let daemon: DeviceDaemonHandle | undefined

  beforeEach(() => {
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-daemon-server-"))
    daemon = undefined
  })

  afterEach(async () => {
    await daemon?.close()
    daemon = undefined
    rmSync(agentDir, { recursive: true, force: true })
  })

  test("#given an ephemeral loopback daemon #when POST delivery, GET list, ack, status #then counts track each step over real HTTP", async () => {
    // given
    upsertDevice(agentDir, device("device-alpha-1234", { name: "Alpha" }))
    daemon = await startDeviceDaemon({ agentDir, host: "127.0.0.1", port: 0 })
    expect(daemon.port).toBeGreaterThan(0)
    expect(daemon.baseUrl).toBe(`http://127.0.0.1:${daemon.port}`)

    // status before any delivery
    const statusBefore = await (await fetch(`${daemon.baseUrl}/status`)).json() as Record<string, unknown>
    expect(statusBefore).toEqual({ ok: true, devices: 1, queued: 0 })

    // devices registry over HTTP
    const devicesRes = await fetch(`${daemon.baseUrl}/devices`)
    expect(devicesRes.status).toBe(200)
    expect(await devicesRes.json()).toEqual([device("device-alpha-1234", { name: "Alpha" })])

    // when POST a delivery envelope
    const envelope = { toDevice: "device-alpha-1234", kind: "session.command", body: { text: "hello peer" } }
    const postRes = await fetch(`${daemon.baseUrl}/deliveries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ envelope }),
    })
    expect(postRes.status).toBe(201)
    const posted = await postRes.json() as { id: string }
    expect(posted.id).toMatch(/^[0-9a-f-]{36}$/)

    // then GET list filtered by device returns it, other device returns empty
    const listRes = await fetch(`${daemon.baseUrl}/deliveries?deviceID=device-alpha-1234`)
    expect(listRes.status).toBe(200)
    expect(await listRes.json()).toEqual([{ id: posted.id, envelope }])
    expect(await (await fetch(`${daemon.baseUrl}/deliveries?deviceID=device-other`)).json()).toEqual([])

    // status counts the queued delivery
    expect(await (await fetch(`${daemon.baseUrl}/status`)).json()).toEqual({ ok: true, devices: 1, queued: 1 })

    // when ack over HTTP
    const ackRes = await fetch(`${daemon.baseUrl}/deliveries/${posted.id}/ack`, { method: "POST" })
    expect(ackRes.status).toBe(200)
    expect(await ackRes.json()).toEqual({ ok: true, id: posted.id })

    // then list empty, status queued back to 0, acked file moved on disk
    expect(await (await fetch(`${daemon.baseUrl}/deliveries`)).json()).toEqual([])
    expect(await (await fetch(`${daemon.baseUrl}/status`)).json()).toEqual({ ok: true, devices: 1, queued: 0 })
    expect(existsSync(join(agentDir, "relay-queue", "queue", "acked", `${posted.id}.json`))).toBe(true)

    // second ack is a JSON 404, not a silent success
    const ackAgain = await fetch(`${daemon.baseUrl}/deliveries/${posted.id}/ack`, { method: "POST" })
    expect(ackAgain.status).toBe(404)
    expect(await ackAgain.json()).toEqual({ error: "delivery not found" })
  })

  test("#given a running daemon #when malformed POSTs and unknown routes hit it #then JSON {error} with no stack and nothing enqueued", async () => {
    // given
    daemon = await startDeviceDaemon({ agentDir, port: 0 })

    // when POST without an envelope object
    const noEnvelope = await fetch(`${daemon.baseUrl}/deliveries`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hello: "world" }),
    })
    expect(noEnvelope.status).toBe(400)
    const noEnvelopeBody = await noEnvelope.json() as Record<string, unknown>
    expect(noEnvelopeBody).toEqual({ error: "envelope must be an object" })
    expect(JSON.stringify(noEnvelopeBody)).not.toContain("at ")

    // when POST invalid JSON
    const badJson = await fetch(`${daemon.baseUrl}/deliveries`, { method: "POST", body: "{nope" })
    expect(badJson.status).toBe(400)
    expect(await badJson.json()).toEqual({ error: "invalid JSON body" })

    // when unknown route / wrong method
    const missing = await fetch(`${daemon.baseUrl}/nope`)
    expect(missing.status).toBe(404)
    expect(await missing.json()).toEqual({ error: "not found" })
    const wrongMethod = await fetch(`${daemon.baseUrl}/status`, { method: "DELETE" })
    expect(wrongMethod.status).toBe(405)
    expect(await wrongMethod.json()).toEqual({ error: "method not allowed" })

    // then nothing was enqueued by the refused posts
    expect(pendingCount(agentDir)).toBe(0)
  })

  test("#given a non-loopback bind without allowLan #when startDeviceDaemon runs #then throws and binds nothing", async () => {
    // when
    const failure = await startDeviceDaemon({ agentDir, host: "0.0.0.0", port: 0 }).then(
      () => null,
      (error: unknown) => error,
    )

    // then
    expect(failure).toBeInstanceOf(Error)
    expect(String(failure instanceof Error ? failure.message : failure)).toContain("allowLan")
    expect(daemon).toBeUndefined()
  })
})
