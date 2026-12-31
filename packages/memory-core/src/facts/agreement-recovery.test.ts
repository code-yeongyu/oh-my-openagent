import { expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { agreementId } from "../agreements/format"
import { agreementItemsOf } from "../agreements/ledger-file"
import { consumeAgreementsNoticeDelta } from "../agreements/notice-watermark"
import { AGREEMENTS_PATH } from "../agreements/types"
import { GitMemoryRepo } from "../git"
import { applyFactsBatch, type FactsBatch } from "./extraction"
import { factsRecordsHash, type FactsApplyRecovery } from "./mutation-plan"
import { applyFactsRecovery } from "./recovery"

const TEXT = "Use the fixture convention"
const ID = agreementId(TEXT)
const AUTHOR = { agentId: "fixture", authorName: "Fixture" }
const ledger = (n: number, date: string) =>
  `---\ndescription: Agreements\n---\n\n- [global] ${TEXT} <!-- id: ${ID}; by: agent; n: ${n}; since: 2026-10-01; last: ${date}; status: active -->\n`

async function fixture(date: string, partial: boolean) {
  const root = await mkdtemp(join(tmpdir(), "agreement-recovery-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const repo = new GitMemoryRepo({ dir: root, agentId: "fixture" })
  await repo.init({ seedFiles: [{ relativePath: AGREEMENTS_PATH, content: ledger(1, "2026-10-01") }] })
  const head = await repo.head()
  if (head === null) throw new Error("missing HEAD")
  const batch: FactsBatch = {
    batchId: randomUUID(),
    records: [],
    agreements: [{ action: "reaffirm", id: ID, date }],
  }
  const pre = await repo.pathState.capture(AGREEMENTS_PATH)
  const oldPost = ledger(2, date)
  const recovery: FactsApplyRecovery = {
    version: 1,
    batchId: batch.batchId,
    headBeforeApply: head,
    recordsHash: factsRecordsHash([], batch.agreements),
    people: null,
    paths: [
      {
        path: AGREEMENTS_PATH,
        pre,
        post: {
          index: { mode: "100644", oid: await repo.pathState.hashIndexBlob(AGREEMENTS_PATH, oldPost, true) },
          worktree: { kind: "file", mode: 0o644, oid: await repo.pathState.hashWorktreeBlob(oldPost, true) },
        },
      },
    ],
  }
  const path = recovery.paths[0]
  if (path === undefined) throw new Error("missing recovery path")
  if (partial) {
    await repo.pathState.setIndex(path.path, path.post.index)
    await repo.pathState.writeWorktree(path.path, path.post.worktree)
  }
  return { root, repo, batch, recovery, pre }
}

for (const partial of [false, true]) {
  for (const [date, expected] of [
    ["2026-10-01", 1],
    ["2026-10-02", 2],
  ] as const) {
    test(`legacy recovery partial=${partial} date=${date} publishes migrated receipts with count ${expected}`, async () => {
      const { root, repo, batch, recovery, pre } = await fixture(date, partial)
      let published: FactsApplyRecovery | undefined
      const result = await applyFactsRecovery(repo, recovery, 1, AUTHOR, {
        batch,
        publishRecovery: async (next) => {
          expect(await repo.pathState.capture(AGREEMENTS_PATH)).toEqual(pre)
          published = next
        },
      })
      expect(result.outcome).toBe("committed")
      expect(published?.agreementEventVersion).toBe(1)
      expect(agreementItemsOf(await readFile(join(root, AGREEMENTS_PATH), "utf8"))[0]?.n).toBe(expected)
      expect((await applyFactsBatch(repo, { ...batch, batchId: randomUUID() }, AUTHOR)).outcome).toBe("no_facts")
      expect((await repo.status()).trim()).toBe("")
    }, 30_000)
  }
}

test("a failed commit after recovery publication leaves a resumable migrated envelope", async () => {
  const { root, repo, batch, recovery } = await fixture("2026-10-02", true)
  let published: FactsApplyRecovery | undefined
  const commit = repo.commitPrepared.bind(repo)
  repo.commitPrepared = async () => {
    throw new Error("fixture commit failure")
  }
  let failure: unknown
  try {
    await applyFactsRecovery(repo, recovery, 1, AUTHOR, {
      batch,
      publishRecovery: async (next) => {
        published = next
      },
    })
  } catch (error) {
    failure = error
  }
  if (!(failure instanceof Error)) throw new Error("expected commit failure")
  expect(failure.message).toBe("fixture commit failure")
  repo.commitPrepared = commit
  if (published === undefined) throw new Error("migration was not published")
  expect((await applyFactsRecovery(repo, published, 1, AUTHOR)).outcome).toBe("committed")
  expect(agreementItemsOf(await readFile(join(root, AGREEMENTS_PATH), "utf8"))[0]?.n).toBe(2)
}, 30_000)

for (const phase of ["before publication", "after index", "after worktree"]) {
  test.each([
    [0, false],
    [1, false],
    [0, true],
    [1, true],
  ] as const)(`5.1.207 eviction ${phase} with n=%i and retired match=%s`, async (n, match) => {
    // given a version 1 transaction with a deleted row and its new source receipt
    const root = await mkdtemp(join(tmpdir(), "agreement-eviction-"))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const repo = new GitMemoryRepo({ dir: root, agentId: "fixture" })
    const header = "---\ndescription: Agreements\n---\n\n"
    const retired = match
      ? "- [global] Check logs <!-- id: 4689baf923; by: agent; n: 2; since: 2025-12-01; status: retired; cap: evicted -->\n"
      : ""
    const before =
      header +
      `- [project] Check artifacts <!-- id: eb6c5e97bd; by: agent; n: ${n}; since: 2026-01-01; status: active -->\n` +
      retired
    const after =
      header +
      "- [global] Check logs <!-- id: 4689baf923; by: agent; n: 1; since: 2026-01-02; last: 2026-01-02; status: active -->\n" +
      retired +
      "<!-- agreement-event: 5a92f73f59a0d55081b711aa25a3d42afc939fa91d733848fcee0db2c3f2b18a -->\n"
    await repo.init({ seedFiles: [{ relativePath: AGREEMENTS_PATH, content: before }] })
    const batch: FactsBatch = {
      batchId: "11111111-2222-4333-8444-555555555555",
      records: [],
      agreements: [
        {
          action: "new",
          applies: "global",
          text: "Check logs",
          date: "2026-01-02",
          source: { sessionId: "s", messageId: "m" },
        },
      ],
    }
    const pre = await repo.pathState.capture(AGREEMENTS_PATH)
    const post = {
      index: { mode: "100644" as const, oid: await repo.pathState.hashIndexBlob(AGREEMENTS_PATH, after, true) },
      worktree: { kind: "file" as const, mode: 0o600, oid: await repo.pathState.hashWorktreeBlob(after, true) },
    }
    const recovery: FactsApplyRecovery = {
      version: 1,
      agreementEventVersion: 1,
      batchId: batch.batchId,
      recordsHash: "40316d4b62c55654f375b6b7ea430d0f642ccaf58f0c02694a26acb8f03f4552",
      headBeforeApply: (await repo.head())!,
      people: null,
      paths: [{ path: AGREEMENTS_PATH, pre, post }],
    }
    if (phase !== "before publication") await repo.pathState.setIndex(AGREEMENTS_PATH, post.index)
    if (phase === "after worktree") await repo.pathState.writeWorktree(AGREEMENTS_PATH, post.worktree)
    // when
    let published: FactsApplyRecovery | undefined
    const result = await applyFactsRecovery(repo, recovery, 1, AUTHOR, {
      batch,
      publishRecovery: async (next) => {
        expect(await repo.pathState.capture(AGREEMENTS_PATH)).toEqual(pre)
        published = next
      },
    })
    // then
    expect(result.outcome).toBe("committed")
    const content = await repo.show("HEAD", AGREEMENTS_PATH)
    expect(agreementItemsOf(content)).toMatchObject([
      { id: "4689baf923", status: "active", n: match ? 2 : 1 },
      {
        id: "eb6c5e97bd",
        scope: "project",
        text: "Check artifacts",
        n,
        since: "2026-01-01",
        status: "retired",
        cap: "evicted",
        at: expect.any(String),
      },
    ])
    expect(content).toContain("5a92f73f59a0d55081b711aa25a3d42afc939fa91d733848fcee0db2c3f2b18a")
    expect(content.match(/id: 4689baf923/g)).toHaveLength(1)
    const options = { noticesDir: join(root, ".git", "notices"), locksDir: join(root, ".git", "locks") }
    expect(await consumeAgreementsNoticeDelta(repo, options)).toMatchObject([{ id: "eb6c5e97bd", n }])
    expect(await consumeAgreementsNoticeDelta(repo, options)).toEqual([])
    expect(published).toMatchObject({ agreementLedgerVersion: 2 })
    expect((await repo.log())[0]?.trailers["Omo-Agreement-Evicted"]).toBe("eb6c5e97bd")
  })
}

test("a drop with no incoming rule stays a drop and records no cap eviction", async () => {
  // given
  const { repo, recovery } = await fixture("2026-10-02", false)
  const content = "---\ndescription: Agreements\n---\n"
  const path = recovery.paths[0]!
  const post = {
    index: { ...path.post.index, oid: await repo.pathState.hashIndexBlob(AGREEMENTS_PATH, content, true) },
    worktree: { ...path.post.worktree, oid: await repo.pathState.hashWorktreeBlob(content, true) },
  }
  // when
  const dropped = { ...recovery, agreementEventVersion: 1 as const, paths: [{ ...path, post }] }
  const result = await applyFactsRecovery(repo, dropped, 1, AUTHOR)
  // then
  expect(result.outcome).toBe("committed")
  expect(await repo.show("HEAD", AGREEMENTS_PATH)).toBe(content)
  expect((await repo.log())[0]?.trailers["Omo-Agreement-Evicted"]).toBeUndefined()
})
