import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { openAccountSession } from "../../memory-core/src/sync/account/session.ts"
import {
  type ChainWireServer,
  startChainWireServer,
} from "../../memory-core/src/sync/account/testing/chain-wire-server.test-support.ts"
import { pinnedDir } from "../../memory-core/src/sync/account/testing/two-members.test-support.ts"
import {
  createWorld,
  type Device,
  freshStateDir,
  newDevice,
  removeWorldStateDirs,
} from "../../memory-core/src/sync/recovery/testing/world.test-support.ts"
import { gitRepo } from "../../memory-core/src/sync/engine/engine-harness.test-support.ts"
import { openDeviceSync, type SyncSession } from "../../memory-core/src/sync/engine/open.ts"
import type { World } from "../../memory-core/src/sync/recovery/testing/world.test-support.ts"
import { deviceRecovery } from "../sdk-sync-recover"
import { contextOver, deviceSection, rootOver, until } from "./sdk-sync-dod.test-support"
import { ENROLLED, recoverWorld, typing } from "./sync-cli-recover.test-support"

// The memory-sync definition of done (#10178), SDK half: a device is turned on, off and recovered only through the omo
// SDK root's sync calls (sync.enable, sync.disable, sync.recover), and sync.status reports each state truthfully. The
// ceremonies and the account service are the production code over the in-process chain wire server; only the terminal
// check is admitted and the engine port reports that no engine runs.

const servers: ChainWireServer[] = []
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop()
})
afterAll(removeWorldStateDirs)

describe("memory sync through the omo SDK root", () => {
  test("#given a signed-in device that has not joined #when it is turned on, approved by a member and turned off #then sync.status reports not joined, joined and on, then off, and the engine no longer opens", async () => {
    const world = await createWorld("acct-sdk-dod")
    const server = startChainWireServer(world.account, world.server.chain(world.account))
    servers.push(server)
    const joiner = await newDevice()
    const joinerPins = freshStateDir()
    const context = contextOver(server, world, joiner, joinerPins)
    const root = rootOver(async () => context)

    expect(await deviceSection(root)).toEqual({ ok: true, joined: false, switch: "on" })

    const approverContext = contextOver(server, world, world.owner, await pinnedDir(world))
    const approver = rootOver(async () => approverContext)
    const shown: string[] = []
    // The approving member's two SDK calls: approve answers the code, and only accept appends to the chain.
    const approval = until(() => server.pending()[0], "the joining device's pending pairing").then(async () => {
      const ready = await approver.sync.approve({})
      if (ready.kind !== "ok") throw new Error(`sync.approve answered ${JSON.stringify(ready)}`)
      await until(() => shown[0], "the joining device's code")
      expect(ready.value.code).toBe(shown[0] ?? "")
      return approver.sync.confirmApproval({ token: ready.value.token, accept: true })
    })
    const enabled = await root.sync.enable({
      confirm: async () => true,
      onCode: async (code) => {
        shown.push(code)
      },
    })
    expect(await approval).toMatchObject({ kind: "ok" })
    expect(enabled).toMatchObject({ kind: "ok", value: { enabled: true } })
    expect(shown).toHaveLength(1)
    expect(await deviceSection(root)).toEqual({ ok: true, joined: true, switch: "on" })

    expect(await root.sync.disable({})).toEqual({ kind: "ok", value: { enabled: false } })
    expect(await deviceSection(root)).toEqual({ ok: true, joined: true, switch: "off" })
    const session = await openAccountSession({
      baseUrl: server.url,
      token: () => server.tokenFor({ ...joiner.principal }),
      account: world.account,
      serviceDeviceId: joiner.principal.id,
      keyring: joiner.keyring,
      pinDir: joinerPins,
      spaceId: new Uint8Array(16),
    })
    expect(session).toEqual({ ok: false, reason: "sync_off" })
  })

  test("#given an account with a recovery phrase and a fresh device #when sync.recover runs with the phrase typed at the terminal #then the device is recovered with sync on, and sync.status reports it joined and on", async () => {
    const { context } = await recoverWorld()
    const root = rootOver(context, deviceRecovery(typing([ENROLLED.join(" ")]).open))
    expect(await deviceSection(root)).toEqual({ ok: true, joined: false, switch: "on" })

    expect(await root.sync.recover({ confirm: async () => true })).toEqual({
      kind: "ok",
      value: { recovered: true, sync: "on", writable: true },
    })
    expect(await deviceSection(root)).toEqual({ ok: true, joined: true, switch: "on" })
  })
})

const SPACE = new Uint8Array(16).fill(3)
const NOTE = (text: string) => `---\ndescription: synced\n---\n${text}\n`
const closers: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})

/** The production engine for one device's memory repository, over the given session (stopped; cycles run by hand). */
async function engineOver(label: string, session: SyncSession, repo?: string) {
  const base = await mkdtemp(join(tmpdir(), `omo-sdk-dod-${label}-`))
  closers.push(() => rm(base, { recursive: true, force: true }))
  const dir = repo ?? join(base, "repo")
  if (repo === undefined) {
    await mkdir(dir, { recursive: true })
    await gitRepo(dir)
  }
  const sync = await openDeviceSync({
    repoDir: dir,
    stateDir: join(base, "state"),
    locksDir: join(base, "locks"),
    session,
    machineId: `m-${label}`,
  })
  if (sync === null) throw new Error(`the engine refused ${label}`)
  closers.push(() => sync.close())
  return { repo: dir, sync }
}

async function memberEngine(server: ChainWireServer, world: World, who: Device, pinDir: string, space = SPACE) {
  const opened = await openAccountSession({
    baseUrl: server.url,
    token: () => server.tokenFor({ ...who.principal }),
    account: world.account,
    serviceDeviceId: who.principal.id,
    keyring: who.keyring,
    pinDir,
    spaceId: space,
  })
  if (!opened.ok) throw new Error(`no account session: ${opened.reason}`)
  return engineOver(who.principal.id, opened.session)
}

describe("recovery over HTTP, followed by the engine", () => {
  test("#given a phrase account served over HTTP, with a member's memory on it #when a fresh device recovers through sync.recover #then sync is on and its engine applies that memory", async () => {
    const { world, device: lost } = await recoverWorld()
    const server = startChainWireServer(world.account, world.server.chain(world.account), { requireConsent: true })
    servers.push(server)
    const owner = contextOver(server, world, world.owner, await pinnedDir(world))
    await owner.pairing.setAccountSync(true)
    await owner.pairing.setDeviceSync(owner.serviceDeviceId, true)
    const writer = await memberEngine(server, world, world.owner, owner.pinDir)
    await writeFile(join(writer.repo, "before.md"), NOTE("before recovery"))
    expect((await writer.sync.engine.runCycle()).pushed).toBe(true)

    const pins = freshStateDir()
    const root = rootOver(
      async () => contextOver(server, world, lost, pins),
      deviceRecovery(typing([ENROLLED.join(" ")]).open),
    )
    expect(await root.sync.recover({ confirm: async () => true })).toEqual({
      kind: "ok",
      value: { recovered: true, sync: "on", writable: true },
    })
    const recovered = await memberEngine(server, world, lost, pins)
    await recovered.sync.engine.runCycle()
    expect(await readFile(join(recovered.repo, "before.md"), "utf8")).toBe(NOTE("before recovery"))
  })
})
