import { afterAll, afterEach, expect, test } from "bun:test"

import { createAccountHttp, createPairingHttp } from "../../memory-core/src/sync/account/index.ts"
import {
  type ChainWireServer,
  startChainWireServer,
} from "../../memory-core/src/sync/account/testing/chain-wire-server.test-support.ts"
import {
  createWorld,
  freshStateDir,
  newDevice,
  removeWorldStateDirs,
} from "../../memory-core/src/sync/recovery/testing/world.test-support.ts"
import type { LiveDevice } from "../../account-core/src/devices"
import { assembleOmoSdk } from "../../omo-senpi/src/components/omo-sdk/assembly.ts"
import { createSyncCore, type SyncCorePorts } from "../sdk-sync-core"

// The #15647 case of the memory-sync definition of done (#10178), written by the definition-of-done lane: sync.status
// over the chain-wire test server, before this device joins and after sync.disable.

const servers: ChainWireServer[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop()
})
afterAll(removeWorldStateDirs)

const unused = (): never => {
  throw new Error("not used by this case")
}

test("#15647 #given the service reports this device as syncing #when it has not joined, and again after sync.disable #then sync.status never shows this device's row as syncing", async () => {
  const world = await createWorld("acct-dod-status")
  const server = startChainWireServer(world.account, world.server.chain(world.account))
  servers.push(server)
  const joiner = await newDevice()
  const pinDir = freshStateDir()
  const token = server.tokenFor({ ...joiner.principal })
  const http = { baseUrl: server.url, token: () => token }
  const serviceRow: LiveDevice = { id: joiner.principal.id, name: "new laptop", syncing: true, current: true }
  const ports: SyncCorePorts = {
    context: async () => ({
      account: world.account,
      serviceDeviceId: joiner.principal.id,
      keyring: joiner.keyring,
      pinDir,
      chain: createAccountHttp(http),
      pairing: createPairingHttp(http),
      authority: { signal: new AbortController().signal, admit: <T>(dispatch: () => T): T => dispatch() },
      listDevices: async () => [serviceRow],
    }),
    engineStatus: async () => ({ kind: "no_engine" }),
    keptBack: async () => [],
    ownership: { waiting: unused, waitingAt: unused, repoAt: unused, decide: unused },
    cwd: "/work",
    terminal: async () => ({ admitted: true }),
    recovery: unused,
    enabling: unused,
    retiring: unused,
    approving: { clock: { now: unused }, run: unused, schedule: unused },
  }
  const root = assembleOmoSdk(
    { env: { OMO_SERVICE_API_URL: "https://accounts.example.test" }, cwd: "/work" },
    { cores: { sync: async () => createSyncCore(ports) } },
  )
  const thisDevice = async () => {
    const answer = await root.sync.status({})
    if (answer.kind !== "ok" || !answer.value.devices.ok)
      throw new Error(`sync.status answered ${JSON.stringify(answer)}`)
    return { device: answer.value.device, row: answer.value.devices.list.find((row) => row.current) }
  }

  const notJoined = await thisDevice()
  expect(notJoined.device).toEqual({ ok: true, joined: false, switch: "on" })
  expect(notJoined.row?.syncing).toBe(false)

  expect(await root.sync.disable({})).toMatchObject({ kind: "ok" })
  const departed = await thisDevice()
  expect(departed.device).toMatchObject({ ok: true, switch: "off" })
  expect(departed.row?.syncing).toBe(false)
})
