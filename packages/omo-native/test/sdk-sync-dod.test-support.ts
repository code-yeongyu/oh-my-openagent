import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { type CeremonyClock, createAccountHttp, createPairingHttp } from "../../memory-core/src/sync/account/index.ts"
import { openAccountSession } from "../../memory-core/src/sync/account/session.ts"
import type { ChainWireServer } from "../../memory-core/src/sync/account/testing/chain-wire-server.test-support.ts"
import type { Device, World } from "../../memory-core/src/sync/recovery/testing/world.test-support.ts"
import { gitRepo } from "../../memory-core/src/sync/engine/engine-harness.test-support.ts"
import { openDeviceSync, type SyncSession } from "../../memory-core/src/sync/engine/open.ts"
import { assembleOmoSdk } from "../../omo-senpi/src/components/omo-sdk/assembly.ts"
import { deviceApprove } from "../sdk-sync-approve"
import { createSyncCore, type SyncCorePorts } from "../sdk-sync-core"
import { deviceEnable } from "../sdk-sync-enable"
import type { SyncContext } from "../sync-context"

const unused = (): never => {
  throw new Error("not used by this case")
}

// The join and approve ceremonies poll every 2 s; this clock yields to the event loop instead of waiting.
const ceremonyClock: CeremonyClock = {
  now: () => Date.now(),
  sleep: () => new Promise((resolve) => setImmediate(resolve)),
}

export async function until<T>(read: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const value = read()
    if (value !== undefined) return value
    if (Date.now() > deadline) throw new Error(`waited 10s for ${what}`)
    await new Promise((resolve) => setImmediate(resolve))
  }
}

export function contextOver(server: ChainWireServer, world: World, who: Device, pinDir: string): SyncContext {
  const token = server.tokenFor({ ...who.principal })
  const options = { baseUrl: server.url, token: () => token }
  return {
    account: world.account,
    serviceDeviceId: who.principal.id,
    keyring: who.keyring,
    pinDir,
    chain: createAccountHttp(options),
    pairing: createPairingHttp(options),
    authority: { signal: new AbortController().signal, admit: <T>(dispatch: () => T): T => dispatch() },
  }
}

export function rootOver(context: () => Promise<SyncContext>, recovery: SyncCorePorts["recovery"] = unused) {
  const ports: SyncCorePorts = {
    context,
    engineStatus: async () => ({ kind: "no_engine" }),
    keptBack: async () => [],
    ownership: { waiting: unused, waitingAt: unused, repoAt: unused, decide: unused },
    cwd: "/work",
    terminal: async () => ({ admitted: true }),
    recovery,
    enabling: deviceEnable({ clock: ceremonyClock, open: () => null }),
    approving: deviceApprove(ceremonyClock),
    retiring: unused,
  }
  return assembleOmoSdk(
    { env: { OMO_SERVICE_API_URL: "https://accounts.example.test" }, cwd: "/work" },
    { cores: { sync: async () => createSyncCore(ports) } },
  )
}

export const deviceSection = async (root: ReturnType<typeof rootOver>) => {
  const answer = await root.sync.status({})
  if (answer.kind !== "ok") throw new Error(`sync.status answered ${JSON.stringify(answer)}`)
  return answer.value.device
}

const SPACE = new Uint8Array(16).fill(3)

/** The production engine for one device's memory repository, over the given session (stopped; cycles run by hand). */
async function engineOver(closers: (() => Promise<unknown>)[], label: string, session: SyncSession) {
  const base = await mkdtemp(join(tmpdir(), `omo-sdk-dod-${label}-`))
  closers.push(() => rm(base, { recursive: true, force: true }))
  const dir = join(base, "repo")
  await mkdir(dir, { recursive: true })
  await gitRepo(dir)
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

export async function memberEngine(
  closers: (() => Promise<unknown>)[],
  server: ChainWireServer,
  world: World,
  who: Device,
  pinDir: string,
) {
  const opened = await openAccountSession({
    baseUrl: server.url,
    token: () => server.tokenFor({ ...who.principal }),
    account: world.account,
    serviceDeviceId: who.principal.id,
    keyring: who.keyring,
    pinDir,
    spaceId: SPACE,
  })
  if (!opened.ok) throw new Error(`no account session: ${opened.reason}`)
  return engineOver(closers, who.principal.id, opened.session)
}
