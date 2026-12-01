import { afterAll, afterEach, expect, test } from "bun:test"

import { creatorAnchor } from "../crypto/anchor.ts"
import { appendEntries, emptyChain } from "../crypto/chain.ts"
import { createRejectionCounter } from "../crypto/rejection.ts"
import { pinTrustAnchor } from "../crypto/trust-pin.ts"
import {
  createWorld,
  type Device,
  freshStateDir,
  newDevice,
  removeWorldStateDirs,
  type World,
} from "../recovery/testing/world.test-support.ts"
import { accountMembers, type MembershipInput, ownSyncState } from "./device-membership"
import { rowSync } from "./device-row-sync"
import { syncPinFiles } from "./device-switch.ts"
import { createAccountHttp } from "./http"
import { type ChainWireServer, startChainWireServer } from "./testing/chain-wire-server.test-support.ts"

const servers: ChainWireServer[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop()
})
afterAll(removeWorldStateDirs)

async function pinned(world: World): Promise<string> {
  const walked = await appendEntries(
    emptyChain(world.account, creatorAnchor(world.account, world.owner.keyring)),
    world.server.chain(world.account),
    createRejectionCounter(),
  )
  if (!walked.ok || walked.state.pin === null) throw new Error("the fixture genesis does not anchor")
  const dir = freshStateDir()
  await pinTrustAnchor(dir, world.account, walked.state.pin)
  return dir
}

function inputOf(world: World, server: ChainWireServer, who: Device, pinDir: string): MembershipInput {
  const token = server.tokenFor({ ...who.principal })
  return {
    account: world.account,
    keyring: who.keyring,
    pinDir,
    chain: createAccountHttp({ baseUrl: server.url, token: () => token }),
  }
}

test("#given a member device with its trust pin #when the account's members are read #then the chain walked from the pin names that member and not a device that never joined (#15647)", async () => {
  const world = await createWorld("acct-members")
  const server = startChainWireServer(world.account, world.server.chain(world.account))
  servers.push(server)
  const stranger = await newDevice()

  const members = await accountMembers(inputOf(world, server, world.owner, await pinned(world)))

  expect(members === null ? null : [...members]).toEqual([world.owner.principal.id])
  expect(members?.has(stranger.principal.id)).toBe(false)
})

test("#given a device with no trust pin #when the account's members are read #then it cannot tell and answers null (#15647)", async () => {
  const world = await createWorld("acct-members-unpinned")
  const server = startChainWireServer(world.account, world.server.chain(world.account))
  servers.push(server)
  const joiner = await newDevice()

  expect(await accountMembers(inputOf(world, server, joiner, freshStateDir()))).toBeNull()
})

test("#given this device's pin directory #when its own state is read #then no pin reads not joined, a pin reads joined, and an off mark reads switch off (#15907)", async () => {
  const world = await createWorld("acct-own-state")
  const empty = freshStateDir()
  expect(await ownSyncState(empty, world.account, "dev_self")).toEqual({ joined: false, switch: "on" })

  const pinDir = await pinned(world)
  expect(await ownSyncState(pinDir, world.account, "dev_self")).toEqual({ joined: true, switch: "on" })

  await syncPinFiles(pinDir).markOff(world.account, "dev_self")
  expect(await ownSyncState(pinDir, world.account, "dev_self")).toEqual({ joined: true, switch: "off" })
})

test("#given a chain that verifies from this device's pin #when a device it does not list is decided #then that device is not a member, never syncing and never unknown (#15907)", async () => {
  const world = await createWorld("acct-row-not-listed")
  const server = startChainWireServer(world.account, world.server.chain(world.account))
  servers.push(server)
  const stranger = await newDevice()

  const members = await accountMembers(inputOf(world, server, world.owner, await pinned(world)))
  const listedAsSyncing = { current: false, syncing: true }

  expect(members).not.toBeNull()
  expect(rowSync({ ...listedAsSyncing, syncPrincipal: stranger.principal.id }, undefined, members)).toBe("not_member")
  expect(rowSync({ ...listedAsSyncing, syncPrincipal: world.owner.principal.id }, undefined, members)).toBe("syncing")
})

test("#given this device's pin names another account's genesis key #when the served chain is walked #then no member set is proven and every device listed as syncing is unknown (#15907)", async () => {
  const served = await createWorld("acct-foreign-pin")
  const foreign = await createWorld("acct-foreign-pin")
  const server = startChainWireServer(served.account, served.server.chain(served.account))
  servers.push(server)

  const members = await accountMembers(inputOf(served, server, served.owner, await pinned(foreign)))

  expect(members).toBeNull()
  expect(rowSync({ current: false, syncing: true, syncPrincipal: served.owner.principal.id }, undefined, members)).toBe(
    "unknown",
  )
})
