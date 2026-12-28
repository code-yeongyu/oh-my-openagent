import { afterAll, afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildIdentityPaths } from "../../memory-core/src/identity/layout.ts"
import { openAccountSession } from "../../memory-core/src/sync/account/session.ts"
import { createPairingHttp } from "../../memory-core/src/sync/account/pairing-http.ts"
import {
  type ChainWireServer,
  startChainWireServer,
} from "../../memory-core/src/sync/account/testing/chain-wire-server.test-support.ts"
import { pinnedDir } from "../../memory-core/src/sync/account/testing/two-members.test-support.ts"
import { gitRepo } from "../../memory-core/src/sync/engine/engine-harness.test-support.ts"
import { openDeviceSync, type SyncSession } from "../../memory-core/src/sync/engine/open.ts"
import {
  approve,
  createWorld,
  type Device,
  newDevice,
  removeWorldStateDirs,
  type World,
} from "../../memory-core/src/sync/recovery/testing/world.test-support.ts"
import { openDesktopSyncAccount } from "../../omo-senpi/src/components/memory/desktop-sync/desktopSyncAccount"
import { createDeviceSessionResolver } from "../../omo-senpi/src/components/memory/device-session/resolver"
import { accountSourceFromSelection } from "../../omo-senpi/src/components/memory/device-session/selected-account-source"
import * as syncRuntime from "../../omo-senpi/src/components/memory/sync-runtime"
import { signInDesktop } from "./desktop-main.test-support"

// The memory-sync definition of done (#10178), fresh desktop sign-in: from the account the desktop main hands the engine
// over its private channel, through the production account source, resolver and engine, the device syncs both ways with
// a CLI member. Harness and scenario by the review on #15701. The macOS keychain and host selection are not covered.

const SPACE = new Uint8Array(16).fill(3)
const NOTE = (text: string) => `---\ndescription: synced\n---\n${text}\n`
const closers: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close()
})
afterAll(removeWorldStateDirs)

async function engineOver(label: string, session: SyncSession, repo?: string) {
  const base = await mkdtemp(join(tmpdir(), `omo-dod-desktop-${label}-`))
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

const pairingOf = (server: ChainWireServer, who: Device) => {
  const token = server.tokenFor({ ...who.principal })
  return createPairingHttp({ baseUrl: server.url, token: () => token })
}

test("#given a member signed in fresh through the desktop app, its account on the private channel #when its engine opens through the production account source and resolver #then it syncs both ways with a CLI member (#14472)", async () => {
  const world = await createWorld("acct-sdk-dod-desktop")
  const second = await newDevice()
  await approve(world, second)
  const server = startChainWireServer(world.account, world.server.chain(world.account), { requireConsent: true })
  closers.push(() => server.stop())
  const base = await mkdtemp(join(tmpdir(), "omo-sdk-dod-desktop-"))
  closers.push(() => rm(base, { recursive: true, force: true }))
  const home = join(base, "home")
  const channel = await signInDesktop({
    home,
    serviceOrigin: server.url,
    token: server.tokenFor({ ...second.principal }),
    account: world.account,
    serviceDeviceId: second.principal.id,
    keyring: second.keyring,
    devices: () => [],
  })
  closers.push(async () => channel.close())
  const source = accountSourceFromSelection({
    selection: async () => ({ kind: "desktop", channel }),
    cli: () => {
      throw new Error("a desktop host never builds the CLI source")
    },
    openAccount: (wire) => openDesktopSyncAccount(wire, home),
  })
  // The sync RPC takes only an operation-capable account; anything else is refused as legacy_source (#14472).
  const signedIn = await source()
  if (signedIn === null || signedIn.kind !== "desktop")
    throw new Error(`no desktop account: ${JSON.stringify(signedIn)}`)
  expect(typeof signedIn.forOperation).toBe("function")
  await signedIn.pairing.setAccountSync(true)
  await signedIn.pairing.setDeviceSync(second.principal.id, true)

  const paths = buildIdentityPaths(join(base, "memory"), "desktop")
  await mkdir(paths.repo, { recursive: true })
  await gitRepo(paths.repo)
  const resolved = await createDeviceSessionResolver({
    source,
    pinDir: await pinnedDir(world),
    loadRuntime: async () => syncRuntime,
  })({ identity: "desktop", paths, space: { profile: "personal", projectDir: base } })
  if (resolved === null || "idle" in resolved) throw new Error(`no desktop session: ${JSON.stringify(resolved)}`)
  const desktop = await engineOver("desktop", resolved, paths.repo)

  const ownerPins = await pinnedDir(world)
  await pairingOf(server, world.owner).setDeviceSync(world.owner.principal.id, true)
  const cli = await memberEngine(
    server,
    world,
    world.owner,
    ownerPins,
    Uint8Array.from(Buffer.from(resolved.space, "hex")),
  )
  await writeFile(join(cli.repo, "to-desktop.md"), NOTE("written on the CLI"))
  await cli.sync.engine.runCycle()
  await desktop.sync.engine.runCycle()
  expect(await readFile(join(desktop.repo, "to-desktop.md"), "utf8")).toBe(NOTE("written on the CLI"))
  await writeFile(join(desktop.repo, "from-desktop.md"), NOTE("written on the desktop"))
  await desktop.sync.engine.runCycle()
  await cli.sync.engine.runCycle()
  expect(await readFile(join(cli.repo, "from-desktop.md"), "utf8")).toBe(NOTE("written on the desktop"))
})
