import { afterAll, afterEach, expect, test } from "bun:test"

import { createAccountHttp, createPairingHttp } from "../../memory-core/src/sync/account/index.ts"
import {
  type ChainWireServer,
  startChainWireServer,
} from "../../memory-core/src/sync/account/testing/chain-wire-server.test-support.ts"
import { creatorAnchor } from "../../memory-core/src/sync/crypto/anchor.ts"
import { appendEntries, emptyChain } from "../../memory-core/src/sync/crypto/chain.ts"
import { createRejectionCounter } from "../../memory-core/src/sync/crypto/rejection.ts"
import { pinTrustAnchor } from "../../memory-core/src/sync/crypto/trust-pin.ts"
import {
  createWorld,
  type Device,
  freshStateDir,
  newDevice,
  removeWorldStateDirs,
  type World,
} from "../../memory-core/src/sync/recovery/testing/world.test-support.ts"
import type { SyncContext } from "../sync-context"
import { accountMembers } from "../sync-status-membership"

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

function contextOf(world: World, server: ChainWireServer, who: Device, pinDir: string): SyncContext {
  const token = server.tokenFor({ ...who.principal })
  const http = { baseUrl: server.url, token: () => token }
  return {
    account: world.account,
    serviceDeviceId: who.principal.id,
    keyring: who.keyring,
    pinDir,
    chain: createAccountHttp(http),
    pairing: createPairingHttp(http),
    authority: { signal: new AbortController().signal, admit: <T>(dispatch: () => T): T => dispatch() },
  }
}

test("#given a member device with its trust pin #when the account's members are read #then the chain walked from the pin names that member and not a device that never joined (#15647)", async () => {
  const world = await createWorld("acct-members")
  const server = startChainWireServer(world.account, world.server.chain(world.account))
  servers.push(server)
  const stranger = await newDevice()

  const members = await accountMembers(contextOf(world, server, world.owner, await pinned(world)))

  expect(members === null ? null : [...members]).toEqual([world.owner.principal.id])
  expect(members?.has(stranger.principal.id)).toBe(false)
})

test("#given a device with no trust pin #when the account's members are read #then it cannot tell and answers null (#15647)", async () => {
  const world = await createWorld("acct-members-unpinned")
  const server = startChainWireServer(world.account, world.server.chain(world.account))
  servers.push(server)
  const joiner = await newDevice()

  expect(await accountMembers(contextOf(world, server, joiner, freshStateDir()))).toBeNull()
})
