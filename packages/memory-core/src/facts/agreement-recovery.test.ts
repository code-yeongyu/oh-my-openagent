import { expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { agreementId } from "../agreements/format"
import { readLedger } from "../agreements/ledger"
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
  for (const date of ["2026-10-01", "2026-10-02"]) {
    test(`saved picture wins on restart, partial=${partial} date=${date}`, async () => {
      // given
      const { repo, batch, recovery } = await fixture(date, partial)
      // when
      const result = await applyFactsRecovery(repo, recovery, 1, AUTHOR, { batch })
      // then
      expect(result.outcome).toBe("committed")
      expect((await readLedger(repo)).rows[0]?.n).toBe(2)
      expect((await applyFactsBatch(repo, { ...batch, batchId: randomUUID() }, AUTHOR)).outcome).toBe("no_facts")
      expect((await repo.status()).trim()).toBe("")
    })
  }
}

test("a restart after moving HEAD finishes the files without a second receipt", async () => {
  // given
  const { root, repo, batch, recovery } = await fixture("2026-10-02", true)
  const setter = repo.pathState.writeIndexIfIdentity.bind(repo.pathState)
  repo.pathState.writeIndexIfIdentity = async () => {
    throw new Error("interrupted after update-ref")
  }
  // when
  await expect(applyFactsRecovery(repo, recovery, 1, AUTHOR, { batch })).rejects.toThrow("interrupted")
  const committed = await repo.head()
  repo.pathState.writeIndexIfIdentity = setter
  const restart = new GitMemoryRepo({ dir: root, agentId: "fixture" })
  const result = await applyFactsRecovery(restart, recovery, 1, AUTHOR)
  // then
  expect(result.outcome).toBe("committed")
  expect(await restart.head()).toBe(committed)
  expect((await readLedger(restart)).rows[0]?.n).toBe(2)
  expect(await readFile(join(root, AGREEMENTS_PATH), "utf8")).toContain("agreement-id:")
  expect((await restart.status()).trim()).toBe("")
})
