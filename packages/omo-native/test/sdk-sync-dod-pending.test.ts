import { afterAll, afterEach, expect, test } from "bun:test"

import {
  type ChainWireServer,
  startChainWireServer,
} from "../../memory-core/src/sync/account/testing/chain-wire-server.test-support.ts"
import { pinnedDir } from "../../memory-core/src/sync/account/testing/two-members.test-support.ts"
import {
  createWorld,
  freshStateDir,
  newDevice,
  removeWorldStateDirs,
} from "../../memory-core/src/sync/recovery/testing/world.test-support.ts"
import { contextOver, deviceSection, rootOver, until } from "./sdk-sync-dod.test-support"

// The #14957 part of the memory-sync definition of done (#10178), contributed by lane G's e2e branch.

const servers: ChainWireServer[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop()
})
afterAll(removeWorldStateDirs)

async function joinerAndMember(name: string) {
  const world = await createWorld(name)
  const server = startChainWireServer(world.account, world.server.chain(world.account))
  servers.push(server)
  const joiner = await newDevice()
  const joinerPins = freshStateDir()
  return { world, server, joiner, joinerPins, memberPins: await pinnedDir(world) }
}

// #14957: approve exists only as the `omo sync approve` verb. On the root it is two calls: sync.approve answers the
// pending join with the code the joining device also shows, and sync.confirmApproval appends only on the person's accept.
async function pendingJoin(name: string) {
  const { world, server, joiner, joinerPins, memberPins } = await joinerAndMember(name)
  const joining = rootOver(async () => contextOver(server, world, joiner, joinerPins))
  const member = rootOver(async () => contextOver(server, world, world.owner, memberPins))
  const shown = Promise.withResolvers<string>()
  const enabled = joining.sync.enable({ confirm: async () => true, onCode: async (code) => shown.resolve(code) })
  const pending = await until(() => server.pending()[0], "the joining device's pending pairing")
  const ready = await member.sync.approve({ id: pending.id })
  if (ready.kind !== "ok") throw new Error(`sync.approve answered ${JSON.stringify(ready)}`)
  return { world, joining, member, enabled, ready: ready.value, joinerCode: shown.promise }
}

test("#14957 #given a pending join #when a member's sync.approve shows the code and the person accepts it with sync.confirmApproval #then the codes match, the device joins and sync.status reports it joined", async () => {
  const { joining, member, enabled, ready, joinerCode } = await pendingJoin("acct-dod-approve")
  expect(ready.code).toMatch(/^\d{6}$/)
  expect(await joinerCode).toBe(ready.code)

  expect(await member.sync.confirmApproval({ token: ready.token, accept: true })).toMatchObject({
    kind: "ok",
    value: { approved: true, device: ready.device },
  })
  expect(await enabled).toMatchObject({ kind: "ok", value: { enabled: true } })
  expect(await deviceSection(joining)).toEqual({ ok: true, joined: true, switch: "on" })
})

test("#14957 #given a pending join with the code shown #when the person declines it with sync.confirmApproval #then it answers approval_denied and nobody joins", async () => {
  const { world, joining, member, enabled, ready } = await pendingJoin("acct-dod-decline")
  const chainBefore = world.server.chain(world.account).length

  const declined = await member.sync.confirmApproval({ token: ready.token, accept: false })

  expect(declined).toMatchObject({ kind: "error", error: { code: "approval_denied", details: { reason: "declined" } } })
  expect(world.server.chain(world.account).length).toBe(chainBefore)
  expect(await deviceSection(joining)).toEqual({ ok: true, joined: false, switch: "on" })
  void enabled.catch(() => undefined)
})
