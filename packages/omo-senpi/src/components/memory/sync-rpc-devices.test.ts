import { afterEach, expect, test } from "bun:test"

import type { SyncDevice } from "./sync-rpc-contract"
import type { DeviceSyncRead } from "./sync-rpc-devices"
import { disposeSyncRpcFixtures, owner, setup } from "./sync-rpc-test-support"

afterEach(disposeSyncRpcFixtures)

const row = (id: string, overrides: Partial<SyncDevice> = {}): Omit<SyncDevice, "sync"> => ({
  id,
  name: id,
  kind: "cli",
  platform: "linux",
  createdAt: "2026-11-30T00:00:00Z",
  lastSeenAt: "2026-11-30T00:01:00Z",
  current: false,
  syncing: true,
  revokedAt: null,
  syncPrincipal: `p_${id}`,
  ...overrides,
})

const LISTED = [
  row("self", { current: true }),
  row("member"),
  row("never-joined"),
  row("left"),
  row("no-key", { syncPrincipal: null }),
  row("switched-off", { syncing: false }),
]

const isDeviceList = (value: unknown): value is { readonly devices: readonly SyncDevice[] } =>
  typeof value === "object" && value !== null && "devices" in value && Array.isArray(value.devices)

async function devicesWith(read: DeviceSyncRead) {
  const f = await setup()
  f.runtime.deviceSync = async () => read
  const original = f.account.forOperation
  f.account.forOperation = async (authority) => ({ ...(await original(authority)), devices: async () => LISTED })
  const answer = await f.call("devices", owner("a").context)
  if (!isDeviceList(answer)) throw new Error(`devices answered ${JSON.stringify(answer)}`)
  return Object.fromEntries(answer.devices.map((device) => [device.id, [device.sync, device.syncing]]))
}

test("#given devices the service lists as syncing #when the desktop reads them #then only proven members read syncing; one that never joined, left or holds no sync key does not (#15907)", async () => {
  const states = await devicesWith({
    own: { joined: true, switch: "on" },
    members: new Set(["p_self", "p_member"]),
  })
  expect(states).toEqual({
    self: ["syncing", true],
    member: ["syncing", true],
    "never-joined": ["not_member", false],
    left: ["not_member", false],
    "no-key": ["not_member", false],
    "switched-off": ["off", false],
  })
})

test("#given this device has not joined #when the desktop reads the devices #then its own row is not a member even though the service lists it as syncing (#15907)", async () => {
  const states = await devicesWith({ own: { joined: false, switch: "on" }, members: null })
  expect(states["self"]).toEqual(["not_member", false])
})

test("#given the chain walk cannot prove membership #when the desktop reads the devices #then every row the service lists as syncing is unknown and none reads syncing (#15907)", async () => {
  const states = await devicesWith({ own: { joined: true, switch: "on" }, members: null })
  expect(states).toEqual({
    self: ["unknown", false],
    member: ["unknown", false],
    "never-joined": ["unknown", false],
    left: ["unknown", false],
    "no-key": ["not_member", false],
    "switched-off": ["off", false],
  })
})
