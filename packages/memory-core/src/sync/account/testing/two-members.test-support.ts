import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { creatorAnchor } from "../../crypto/anchor.ts"
import { appendEntries, emptyChain } from "../../crypto/chain.ts"
import { createRejectionCounter } from "../../crypto/rejection.ts"
import { pinTrustAnchor } from "../../crypto/trust-pin.ts"
import { gitRepo } from "../../engine/engine-harness.test-support.ts"
import { openDeviceSync } from "../../engine/open.ts"
import type { Clock, SyncLog } from "../../engine/ports.ts"
import {
  approve,
  createWorld,
  type Device,
  freshStateDir,
  newDevice,
  type World,
} from "../../recovery/testing/world.test-support.ts"
import { openAccountSession } from "../session.ts"
import { startChainWireServer } from "./chain-wire-server.test-support.ts"

const SPACE = new Uint8Array(16).fill(3)

export async function pinnedDir(world: World): Promise<string> {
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

export type TwoMembersOptions = {
  /** The account event stream (`GET /v1/me/events`); without it the engines poll. */
  readonly stream?: boolean
  /** Both engines' timers; the system clock unless given. */
  readonly clock?: Clock
  readonly log?: (label: string) => SyncLog
}

/**
 * Two member devices of one account (the owner and an approved second device), each running the production engine over
 * the production account session against the in-process chain wire server. Every resource goes onto `cleanup`.
 */
export async function twoMembers(name: string, cleanup: (() => Promise<unknown>)[], options: TwoMembersOptions = {}) {
  const world = await createWorld(name)
  const second = await newDevice()
  await approve(world, second)
  const server = startChainWireServer(world.account, world.server.chain(world.account), {
    ...(options.stream === undefined ? {} : { stream: options.stream }),
  })
  cleanup.push(() => server.stop())

  const device = async (label: string, who: Device) => {
    const base = await mkdtemp(join(tmpdir(), `omo-account-${label}-`))
    cleanup.push(() => rm(base, { recursive: true, force: true }))
    const repo = join(base, "repo")
    await mkdir(repo, { recursive: true })
    await gitRepo(repo)
    const token = server.tokenFor({ ...who.principal })
    const opened = await openAccountSession({
      baseUrl: server.url,
      token: () => token,
      account: world.account,
      serviceDeviceId: "service-device",
      keyring: who.keyring,
      pinDir: await pinnedDir(world),
      spaceId: SPACE,
    })
    if (!opened.ok) throw new Error(`no session for ${label}: ${opened.reason}`)
    const log = options.log?.(label)
    const sync = await openDeviceSync({
      repoDir: repo,
      stateDir: join(base, "state"),
      locksDir: join(base, "locks"),
      session: opened.session,
      machineId: `m-${label}`,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(log === undefined ? {} : { log }),
    })
    if (sync === null) throw new Error(`engine refused for ${label}`)
    cleanup.push(() => sync.close())
    return { repo, sync }
  }
  return [await device("a", world.owner), await device("b", second), server] as const
}
