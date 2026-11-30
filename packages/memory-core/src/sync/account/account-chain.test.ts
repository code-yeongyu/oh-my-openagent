import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { creatorAnchor } from "../crypto/anchor.ts"
import { appendEntries, emptyChain } from "../crypto/chain.ts"
import type { KeyringEntry } from "../crypto/entry.ts"
import { createRejectionCounter } from "../crypto/rejection.ts"
import { loadTrustAnchor, pinTrustAnchor } from "../crypto/trust-pin.ts"
import { createHttpTransport } from "../engine/adapters/http-transport.ts"
import { GIT_TEST_TIMEOUT, gitRepo } from "../engine/engine-harness.test-support.ts"
import { openDeviceSync } from "../engine/open.ts"
import type { PulledEntry } from "../engine/ports.ts"
import {
  approve,
  createWorld,
  freshStateDir,
  newDevice,
  removeWorldStateDirs,
  type World,
} from "../recovery/testing/world.test-support.ts"
import { DISAGREEMENT_BACKOFF_MS, openAccountChain } from "./account-chain.ts"
import { createAccountHttp } from "./http.ts"
import { openAccountSession } from "./session.ts"
import { createChainVerifier } from "./verifier.ts"
import { type ChainWireServer, startChainWireServer } from "./testing/chain-wire-server.test-support.ts"
import { pushBatch } from "./testing/push-batch.test-support.ts"

const SPACE = new Uint8Array(16).fill(7)
const HOUR = 3_600_000

const servers: ChainWireServer[] = []
const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn()
  for (const server of servers.splice(0)) await server.stop()
})
afterAll(removeWorldStateDirs)

async function pinnedDir(world: World): Promise<string> {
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

// Seq 1 is the genesis keyring row, 2 a batch, 3 the keyring row that approves a second device, 4 a batch.
async function fourRowAccount(wire: { readonly entriesBatchId?: boolean } = {}) {
  const world = await createWorld("acct-chain")
  const server = startChainWireServer(world.account, world.server.chain(world.account), wire)
  servers.push(server)
  const token = server.tokenFor({ ...world.owner.principal })
  const pinDir = await pinnedDir(world)
  const opened = await openAccountSession({
    baseUrl: server.url,
    token: () => token,
    account: world.account,
    serviceDeviceId: "service-device",
    keyring: world.owner.keyring,
    pinDir,
    spaceId: SPACE,
  })
  if (!opened.ok) throw new Error(`no session: ${opened.reason}`)
  await pushBatch(opened.session, { baseSeq: 1, key: "notes/a.md", text: "before" })
  await approve(world, await newDevice())
  await pushBatch(opened.session, { baseSeq: 3, key: "notes/a.md", text: "after" })
  expect(world.server.chain(world.account).map((entry) => entry.kind)).toEqual(["keyring", "batch", "keyring", "batch"])
  return { world, server, token, pinDir }
}

// The real HTTP client against the server, with two knobs: a page size cap like the service's, and
// a `/keys` answer that disagrees with `/entries` for one seq. It counts both list reads, can leave seqs out of the
// `/entries` answer, and can change the `/entries` digest of one row.
function servedHttp(input: { url: string; token: string; page?: number }) {
  const real = createAccountHttp({ baseUrl: input.url, token: () => input.token })
  const knobs = {
    badKeyringSeq: null as number | null,
    withheld: new Set<number>(),
    entriesDigest: null as { readonly seq: number; readonly digest: string } | null,
  }
  const reads = { entries: 0, keys: 0 }
  const http = {
    ...real,
    listEntriesAfter: async (after: number) => {
      reads.entries += 1
      return (
        (await real.listEntriesAfter(after))
          ?.filter((row) => !knobs.withheld.has(row.seq))
          .map((row) =>
            knobs.entriesDigest !== null && row.seq === knobs.entriesDigest.seq
              ? { ...row, digest: knobs.entriesDigest.digest }
              : row,
          )
          .slice(0, input.page ?? Number.MAX_SAFE_INTEGER) ?? null
      )
    },
    listKeys: async () => {
      reads.keys += 1
      return (
        (await real.listKeys())?.map((entry): KeyringEntry =>
          entry.seq === knobs.badKeyringSeq ? { ...entry, digest: `${entry.digest}x` } : entry,
        ) ?? null
      )
    },
  }
  return { http, knobs, reads }
}

async function openChain(
  world: World,
  pinDir: string,
  http: ReturnType<typeof servedHttp>["http"],
  now?: () => number,
) {
  const pin = await loadTrustAnchor(pinDir, world.account)
  if (!pin.ok) throw new Error(`no pin: ${pin.reason}`)
  const lines: string[] = []
  const rejections = createRejectionCounter((line) => lines.push(line))
  const chain = await openAccountChain({
    account: world.account,
    anchor: pin.anchor,
    keyring: world.owner.keyring,
    http,
    rejections,
    ...(now === undefined ? {} : { now }),
  })
  return { chain, rejections, lines }
}

const keyringRow = (seq: number): PulledEntry => ({
  seq,
  kind: "keyring",
  batchId: null,
  digest: "",
  objectId: "",
  author: "keyring",
})

describe("account chain over served pages", () => {
  test("valid, bad keyring row, valid: the row before is kept, the bad one counted, the one after held and then kept", async () => {
    const { world, server, token, pinDir } = await fourRowAccount()
    const { http, knobs } = servedHttp({ url: server.url, token })
    knobs.badKeyringSeq = 3
    let now = 0
    const { chain, rejections, lines } = await openChain(world, pinDir, http, () => now)

    expect((await chain.reach(2)).kind).toBe("batch")
    expect(rejections.count()).toBe(1)
    expect(lines).toEqual(["sync.batch.rejected keyring_mismatch"])
    expect((await chain.reach(3)).kind).toBe("pending")
    expect((await chain.reach(4)).kind).toBe("pending")
    expect(chain.state().head?.seq).toBe(2)

    // The same disagreement is not read again until its backoff passes (see the backoff test below).
    knobs.badKeyringSeq = null
    now = HOUR
    expect((await chain.reach(4)).kind).toBe("batch")
    expect((await chain.reach(3)).kind).toBe("keyring")
    expect(chain.state().head?.seq).toBe(4)
  }, 30_000)

  // #10654: the held position is the readable row's own seq, not one past the rows walked. A gap before the row is a
  // real gap; the row itself is held as an inconsistent server answer, and the verifier tells the two apart.
  test("a gap served before a keyring row the server disagrees on: the gap is unknown, the row is held at its own seq", async () => {
    const { world, server, token, pinDir } = await fourRowAccount()
    const { http, knobs } = servedHttp({ url: server.url, token })
    knobs.badKeyringSeq = 3
    knobs.withheld.add(2)
    const { chain, rejections } = await openChain(world, pinDir, http)

    expect(chain.state().head?.seq).toBe(1)
    expect(await chain.reach(2)).toEqual({ kind: "unknown" })
    expect(await chain.reach(3)).toEqual({ kind: "pending", reason: "inconsistent" })
    expect(await chain.reach(4)).toEqual({ kind: "pending", reason: "inconsistent" })

    const verifier = createChainVerifier({ chain, spaceId: SPACE, rejections })
    const batchRow: PulledEntry = { seq: 2, kind: "batch", batchId: "b", digest: "", objectId: "o", author: "a" }
    expect(await verifier.verifyEntry(batchRow, new Uint8Array())).toEqual({ ok: false, code: "sequence_gap" })
    expect(await verifier.verifyEntry(keyringRow(3), new Uint8Array())).toEqual({
      ok: false,
      code: "server_inconsistent",
    })
  }, 30_000)

  test("an identical disagreement is not read from /keys again until its backoff passes; a changed answer is read at once", async () => {
    const { world, server, token, pinDir } = await fourRowAccount()
    const { http, knobs, reads } = servedHttp({ url: server.url, token })
    knobs.badKeyringSeq = 3
    let now = 0
    const { chain, lines } = await openChain(world, pinDir, http, () => now)
    expect(reads).toEqual({ entries: 1, keys: 1 })

    // Within the first backoff each cycle reads /entries only, sees the same row and keeps holding it.
    for (let cycle = 1; cycle <= 3; cycle += 1) {
      now = cycle * 1_000
      expect(await chain.reach(4)).toEqual({ kind: "pending", reason: "inconsistent" })
    }
    expect(reads).toEqual({ entries: 4, keys: 1 })
    expect(lines).toEqual(["sync.batch.rejected keyring_mismatch"])

    // The backoff passes: both lists are read again, the same disagreement doubles the wait.
    now = DISAGREEMENT_BACKOFF_MS
    await chain.reach(4)
    expect(reads).toEqual({ entries: 5, keys: 2 })
    now = DISAGREEMENT_BACKOFF_MS * 2
    await chain.reach(4)
    expect(reads.keys).toBe(2)
    now = DISAGREEMENT_BACKOFF_MS * 3
    await chain.reach(4)
    expect(reads.keys).toBe(3)

    // A changed /entries answer for the held row is read against /keys at once, still inside the backoff.
    now += 1
    knobs.entriesDigest = { seq: 3, digest: "changed" }
    expect(await chain.reach(4)).toEqual({ kind: "pending", reason: "inconsistent" })
    expect(reads.keys).toBe(4)
    expect(lines).toHaveLength(4)

    // That new disagreement starts over at the first backoff, and an agreeing server is then taken.
    knobs.entriesDigest = null
    knobs.badKeyringSeq = null
    expect(await chain.reach(4)).toEqual({ kind: "batch", batch: expect.anything() })
    expect(reads.keys).toBe(5)
  }, 30_000)

  test("a row the device cannot read is counted with its reason only and holds the rest", async () => {
    const { world, server, token, pinDir } = await fourRowAccount()
    const { http } = servedHttp({ url: server.url, token })
    let garbled = true
    const reading = {
      ...http,
      listEntriesAfter: async (after: number) =>
        (await http.listEntriesAfter(after))?.map((row) =>
          garbled && row.seq === 3 ? { ...row, seq: "three" } : row,
        ) ?? null,
    }
    const { chain, lines } = await openChain(world, pinDir, reading as typeof http)

    expect((await chain.reach(2)).kind).toBe("batch")
    expect((await chain.reach(4)).kind).toBe("pending")
    expect(lines).toEqual(["sync.batch.rejected entry_unreadable", "sync.batch.rejected entry_unreadable"])
    garbled = false
    expect((await chain.reach(4)).kind).toBe("batch")
  }, 30_000)

  test(
    "the engine shows a keyring row the server disagrees on as server_inconsistent, not sequence_gap",
    async () => {
      const { world, server, token, pinDir } = await fourRowAccount()
      const { http, knobs } = servedHttp({ url: server.url, token })
      knobs.badKeyringSeq = 3
      const base = await mkdtemp(join(tmpdir(), "omo-account-chain-"))
      cleanup.push(() => rm(base, { recursive: true, force: true }))
      const repo = join(base, "repo")
      await mkdir(repo, { recursive: true })
      await gitRepo(repo)
      // Another space than the pushed batches: seq 2 verifies and carries nothing for this engine.
      const opened = await openAccountSession({
        chain: http,
        transport: createHttpTransport({ baseUrl: server.url, token: () => token }),
        account: world.account,
        serviceDeviceId: "service-device",
        keyring: world.owner.keyring,
        pinDir,
        spaceId: new Uint8Array(16).fill(9),
        now: () => 0,
      })
      if (!opened.ok) throw new Error(`no session: ${opened.reason}`)
      const sync = await openDeviceSync({
        repoDir: repo,
        stateDir: join(base, "state"),
        locksDir: join(base, "locks"),
        session: opened.session,
        machineId: "m-chain",
      })
      if (sync === null) throw new Error("engine refused")
      cleanup.push(() => sync.close())

      await sync.engine.runCycle()
      expect(await sync.engine.status()).toEqual({ kind: "paused", seq: 3, code: "server_inconsistent" })
    },
    GIT_TEST_TIMEOUT * 2,
  )

  // Both /entries shapes the service has served: the contract SyncPullEntry row (batch_id on batch
  // rows, null on keyring rows) and, since it dropped that field, the SyncEntry row (no batch_id).
  test.each([
    ["with batch_id (the contract SyncPullEntry shape)", true],
    ["without batch_id (the SyncEntry shape)", false],
  ] as const)(
    "rows served one page at a time are all walked, so membership past the first page is found: %s",
    async (_shape, entriesBatchId) => {
      const { world, server, token, pinDir } = await fourRowAccount({ entriesBatchId })
      const { http } = servedHttp({ url: server.url, token, page: 1 })
      const { chain } = await openChain(world, pinDir, http)
      expect(chain.state().head?.seq).toBe(4)
      expect(chain.isMember()).toBe(true)
      expect((await chain.reach(4)).kind).toBe("batch")
    },
    30_000,
  )
})
