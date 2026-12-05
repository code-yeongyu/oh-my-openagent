// #15423: the account session of a device left `joined-read-only` hands the engine the device's write hold, read from
// the pin directory recovery wrote it to, on every check: held until recovery releases it, then free.

import { afterAll, afterEach, expect, test } from "bun:test"

import { createRejectionCounter } from "../crypto/rejection.ts"
import { createRecoveryBridge, recoverOnFreshDevice } from "../recovery/index.ts"
import { fakeAuthenticator } from "../recovery/testing/fake-passkey.test-support.ts"
import {
  createWorld,
  freshStateDir,
  newDevice,
  RP_ID,
  removeWorldStateDirs,
  transportFor,
} from "../recovery/testing/world.test-support.ts"
import { releaseWriteHold } from "../recovery/write-hold.ts"
import { openAccountSession } from "./session.ts"
import { type ChainWireServer, startChainWireServer } from "./testing/chain-wire-server.test-support.ts"

const servers: ChainWireServer[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop()
})
afterAll(removeWorldStateDirs)

test("#given a device whose recovery joined read-only #when its account session opens #then the engine sees the write hold until it is released", async () => {
  const world = await createWorld("acct-session-hold")
  const device = await newDevice()
  const pinDir = freshStateDir()
  world.server.refuseRotations = true
  expect(
    await recoverOnFreshDevice({
      account: world.account,
      rpId: RP_ID,
      keyring: device.keyring,
      bridge: createRecoveryBridge(fakeAuthenticator(world.provider), device.keyring),
      transport: transportFor(world, device),
      rejections: createRejectionCounter(),
      stateDir: pinDir,
    }),
  ).toMatchObject({ state: "joined-read-only" })
  const server = startChainWireServer(world.account, world.server.chain(world.account))
  servers.push(server)
  const token = server.tokenFor({ ...device.principal })
  const opened = await openAccountSession({
    baseUrl: server.url,
    token: () => token,
    account: world.account,
    serviceDeviceId: "service-device",
    keyring: device.keyring,
    pinDir,
    spaceId: new Uint8Array(16).fill(5),
  })
  if (!opened.ok) throw new Error(`no session for the held device: ${opened.reason}`)
  expect(await opened.session.writeHeld?.()).toBe(true)
  await releaseWriteHold(pinDir, world.account)
  expect(await opened.session.writeHeld?.()).toBe(false)
})
