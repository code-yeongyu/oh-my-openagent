import { afterEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { GitMemoryRepo } from "../git"
import { removeTree } from "../../../../test-support/remove-tree"
import {
  AGREEMENTS_NOTICE_WATERMARK_FILENAME,
  consumeAgreementsNoticeDelta,
  queueAgreementRefusals,
} from "./notice-watermark"
import { AGREEMENTS_PATH } from "./types"
import { observeWatermarkPublication, withWatermarkReadFault } from "../concurrency/watermark-publication.test-support"
import { createLockRecord, noticeLockPath, withLock } from "../locks"
import * as locks from "../locks"
import * as ledger from "./ledger-file"

const AUTHOR = { agentId: "agent-one", authorName: "Facts Extractor" }
const line = (n: number, status: string) =>
  `- [global] Never filter the monitor <!-- id: 3f9a1c0b2e; by: agent; n: ${n}; status: ${status} -->`
const roots: string[] = []

setDefaultTimeout(20_000)

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => removeTree(root, { maxRetries: 10, retryDelay: 200 })))
})

async function fixture() {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "agreements-notice-")))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "memory"), agentId: AUTHOR.agentId })
  await repo.init()
  await mkdir(join(repo.dir, "system"), { recursive: true })
  const options = { noticesDir: join(root, "notices"), locksDir: join(root, "locks") }
  const commitLedger = async (body: string) => {
    await writeFile(join(repo.dir, AGREEMENTS_PATH), `---\ndescription: Agreements\n---\n\n${body}\n`)
    await repo.commitWrite([AGREEMENTS_PATH], "ledger", AUTHOR)
  }
  return { repo, options, commitLedger }
}

describe("needs-human notice watermark (exactly-once contract)", () => {
  it("#given duplicate flagged ids already announced #when the notice lock is held #then the warm path avoids reacquisition", async () => {
    // given
    const { repo, options, commitLedger } = await fixture()
    await commitLedger(line(3, "needs-human"))
    await consumeAgreementsNoticeDelta(repo, options)
    const record = await createLockRecord("duplicate notice test")
    // when
    await withLock(noticeLockPath(options.locksDir), record, async () => {
      const acquisition = spyOn(locks, "createLockRecord")
      // The parser currently dedupes; exercise the watermark's own set contract independently.
      const itemsOf = ledger.agreementItemsOf
      const duplicated = spyOn(ledger, "agreementItemsOf").mockImplementation((content) =>
        itemsOf(content).flatMap((item) => [item, item]),
      )
      try {
        const result = await consumeAgreementsNoticeDelta(repo, { ...options, waitTimeoutMs: 0 })
        // then
        expect(result).toEqual([])
        expect(acquisition).not.toHaveBeenCalled()
      } finally {
        acquisition.mockRestore()
        duplicated.mockRestore()
      }
    })
  })

  it.each([undefined, "{", '{"version":2}'])(
    "#given no flagged items and watermark %j #when consumed #then the locked path establishes valid empty state",
    async (initial) => {
      const { repo, options, commitLedger } = await fixture()
      await commitLedger(line(0, "active"))
      const target = join(options.noticesDir, AGREEMENTS_NOTICE_WATERMARK_FILENAME)
      if (initial !== undefined) {
        await mkdir(options.noticesDir, { recursive: true })
        await writeFile(target, initial, "utf8")
      }
      expect(await consumeAgreementsNoticeDelta(repo, options)).toEqual([])
      expect(JSON.parse(await readFile(target, "utf8"))).toEqual({ version: 1, announced: [] })
    },
  )

  it("#given staged publication #when the writer pauses after truncation and partial writes #then readers see old or new state and each writer owns a unique temporary", async () => {
    const { repo, options, commitLedger } = await fixture()
    await commitLedger(line(3, "needs-human"))
    await consumeAgreementsNoticeDelta(repo, options)
    const target = join(options.noticesDir, AGREEMENTS_NOTICE_WATERMARK_FILENAME)
    const temporaries: string[] = []
    for (const status of ["active", "needs-human"]) {
      await commitLedger(line(status === "active" ? 0 : 3, status))
      temporaries.push(await observeWatermarkPublication(target, () => consumeAgreementsNoticeDelta(repo, options)))
      expect(JSON.parse(await readFile(target, "utf8"))).toEqual({
        version: 1,
        announced: status === "active" ? [] : ["3f9a1c0b2e"],
      })
    }
    expect(new Set(temporaries).size).toBe(2)
  })

  it.each(["malformed", "invalid-shape", "missing", "unreadable"] as const)(
    "#given a %s unlocked read #when acknowledged #then the locked reread clears the watermark and permits a later reflag",
    async (fault) => {
      const { repo, options, commitLedger } = await fixture()
      await commitLedger(line(3, "needs-human"))
      await consumeAgreementsNoticeDelta(repo, options)
      await commitLedger(line(0, "active"))
      const target = join(options.noticesDir, AGREEMENTS_NOTICE_WATERMARK_FILENAME)
      await withWatermarkReadFault(target, fault, async () => {
        expect(await consumeAgreementsNoticeDelta(repo, options)).toEqual([])
      })
      expect(JSON.parse(await readFile(target, "utf8"))).toEqual({ version: 1, announced: [] })
      await commitLedger(line(3, "needs-human"))
      expect((await consumeAgreementsNoticeDelta(repo, options)).map((item) => item.id)).toEqual(["3f9a1c0b2e"])
    },
  )

  it("#given an item that just crossed the threshold #when consumed concurrently and again #then it is announced once", async () => {
    // given
    const { repo, options, commitLedger } = await fixture()
    await commitLedger(line(3, "needs-human"))

    // when
    const concurrent = await Promise.all([
      consumeAgreementsNoticeDelta(repo, options),
      consumeAgreementsNoticeDelta(repo, options),
    ])
    const second = await consumeAgreementsNoticeDelta(repo, options)

    // then
    expect(concurrent.flat().map((item) => item.id)).toEqual(["3f9a1c0b2e"])
    expect(second).toEqual([])
  })

  it("#given an announced item the person acknowledged #when it is flagged again #then it is announced again", async () => {
    // given
    const { repo, options, commitLedger } = await fixture()
    await commitLedger(line(3, "needs-human"))
    await consumeAgreementsNoticeDelta(repo, options)
    await commitLedger(line(0, "active"))
    await consumeAgreementsNoticeDelta(repo, options)

    // when
    await commitLedger(line(3, "needs-human"))
    const again = await consumeAgreementsNoticeDelta(repo, options)

    // then
    expect(again.map((item) => item.n)).toEqual([3])
  })
})

it("#given a legacy pending refusal #when more requests arrive #then one line covers the rule and only recent sources are retained", async () => {
  // given
  const { repo, options, commitLedger } = await fixture()
  await commitLedger(line(1, "active"))
  const target = join(options.noticesDir, AGREEMENTS_NOTICE_WATERMARK_FILENAME)
  const rule = { text: "Ask before merging", maxItems: 64 }
  await mkdir(options.noticesDir, { recursive: true })
  await writeFile(
    join(options.noticesDir, "agreements-flagged.json"),
    JSON.stringify({ version: 1, announced: [], pending: [rule] }),
  )
  const seen: unknown[] = []
  const deliver = () => consumeAgreementsNoticeDelta(repo, { ...options, onRefusal: (notice) => seen.push(notice) })
  // when
  await deliver()
  expect(seen).toEqual([rule])
  const requests = Array.from({ length: 257 }, (_, i) => ({ ...rule, eventKey: i.toString(16).padStart(64, "0") }))
  await queueAgreementRefusals(options, requests)
  await deliver()
  await commitLedger(line(3, "needs-human"))
  await deliver()
  await queueAgreementRefusals(options, requests.slice(1))
  await deliver()
  // then
  expect(seen).toEqual([rule, rule])
  expect(JSON.parse(await readFile(target, "utf8")).delivered).toEqual(requests.slice(1).map((item) => item.eventKey))
})

it.each(["proposal", "flag"])("announces a second %s without observing the intervening reset", async (kind) => {
  // given
  const { repo, options, commitLedger } = await fixture()
  const episode = (day: number) => {
    const stamp = `2026-01-0${day}T00:00:00Z`
    return kind === "proposal"
      ? line(0, "active") + `\n<!-- agreement-retirement: 3f9a1c0b2e ${stamp} Finished -->`
      : line(3, "needs-human; ack: " + stamp)
  }
  await commitLedger(episode(1))
  expect(await consumeAgreementsNoticeDelta(repo, options)).toHaveLength(1)
  // when
  await commitLedger(episode(2))
  // then
  expect(await consumeAgreementsNoticeDelta(repo, options)).toHaveLength(1)
  expect(await consumeAgreementsNoticeDelta(repo, options)).toEqual([])
})

it("imports announced ids once even if a released client overwrites its watermark", async () => {
  // given
  const { repo, options, commitLedger } = await fixture()
  await commitLedger(line(3, "needs-human"))
  const old = join(options.noticesDir, "agreements-flagged.json")
  await mkdir(options.noticesDir)
  await writeFile(old, JSON.stringify({ version: 1, announced: ["3f9a1c0b2e"] }))
  // when
  expect(await consumeAgreementsNoticeDelta(repo, options)).toEqual([])
  await writeFile(old, JSON.stringify({ version: 1, announced: [] }))
  // then
  expect(await consumeAgreementsNoticeDelta(repo, options)).toEqual([])
  // A corrupted new file cannot authorize a second import of released state.
  await writeFile(old, JSON.stringify({ version: 1, announced: ["3f9a1c0b2e"] }))
  await writeFile(join(options.noticesDir, AGREEMENTS_NOTICE_WATERMARK_FILENAME), "{")
  expect(await consumeAgreementsNoticeDelta(repo, options)).toHaveLength(1)
})
