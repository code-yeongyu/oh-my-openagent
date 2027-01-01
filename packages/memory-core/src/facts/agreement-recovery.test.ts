import { expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { agreementId } from "../agreements/format"
import { readLedger } from "../agreements/ledger"
import { AGREEMENTS_PATH } from "../agreements/types"
import { GitMemoryRepo } from "../git"
import { applyFactsBatch, type FactsBatch } from "./extraction"
import { factsRecordsHash, type FactsApplyRecovery } from "./mutation-plan"
import { applyFactsRecovery } from "./recovery"
import { unstageHeldList, killWriter } from "../agreements/devices.test-support"
import type { planFactsMutation } from "./mutation-plan"

const {
  planFactsMutation: planReleased,
}: { planFactsMutation: typeof planFactsMutation } = require("./fixtures/released-planner.mjs")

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
      if (partial) await unstageHeldList(repo, () => applyFactsRecovery(repo, recovery, 1, AUTHOR))
      const result = await applyFactsRecovery(repo, recovery, 1, AUTHOR)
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
  const { root, repo, recovery } = await fixture("2026-10-02", true)
  await unstageHeldList(repo, () => applyFactsRecovery(repo, recovery, 1, AUTHOR))
  const setter = repo.pathState.writeIndexIfIdentity.bind(repo.pathState)
  repo.pathState.writeIndexIfIdentity = async () => {
    throw new Error("interrupted after update-ref")
  }
  // when
  expect((await applyFactsRecovery(repo, recovery, 1, AUTHOR)).outcome).toBe("committed")
  expect((await repo.status()).trim()).not.toBe("")
  const committed = await repo.head()
  repo.pathState.writeIndexIfIdentity = setter
  const restart = new GitMemoryRepo({ dir: root, agentId: "fixture" })
  const result = await applyFactsRecovery(restart, recovery, 1, AUTHOR)
  // then
  expect(result.outcome).toBe("committed")
  expect(await restart.head()).toBe(committed)
  expect((await readLedger(restart)).rows[0]?.n).toBe(2)
  expect(await readFile(join(root, AGREEMENTS_PATH), "utf8")).toContain("log: l")
  expect((await restart.status()).trim()).toBe("")
})

const date = "2026-12-01"
const note = (text: string) => ({ scope: "project" as const, date, text })
const path = "notes/facts/2026-12.md"
function mixed(text: string) {
  return {
    batchId: randomUUID(),
    records: [note(text)],
    agreements: [
      {
        action: "reaffirm" as const,
        id: ID,
        date,
        source: { sessionId: "session", messageId: "first", sentAt: date + "T01:00:00Z" },
      },
    ],
  }
}

test.each([false, true])("S5/S6 a moved note cannot truncate a multiline fact, released=%s", async (released) => {
  // given
  const { repo } = await fixture(date, false)
  const text = "Deploy is permitted\nonly in staging"
  const batch = mixed(text)
  const recovery = released ? await planReleased(repo, batch, undefined) : await killWriter(repo, "plan", { batch })
  if (!recovery) throw Error("missing plan")
  const entry = recovery.paths.find((p) => p.path === path)
  if (!entry) throw Error("missing note")
  expect(await repo.pathState.readBlob(entry.post.worktree.oid)).toContain(text)
  await applyFactsBatch(repo, { batchId: randomUUID(), records: [note("Other fact")] }, AUTHOR)
  const other = await repo.show("HEAD", path)
  // when
  for (let i = 0; i < 2; i++)
    expect((await applyFactsBatch(repo, batch, AUTHOR, { recovery })).outcome).toBe("parent_dirty")
  // then
  expect(await repo.show("HEAD", path)).toBe(other)
  expect(other).toContain("Other fact")
  expect((await readLedger(repo)).rows[0]?.n).toBe(2)
  const retried = await applyFactsBatch(repo, batch, AUTHOR)
  expect(retried.outcome).toBe("committed")
  const body = await repo.show("HEAD", path)
  expect(body.match(/Deploy is permitted/g)).toHaveLength(1)
  expect(body).toContain(text)
  expect(body).toContain("Other fact")
})

test.each([false, true])(
  "S5 deleting a monthly note after commit keeps its path retired, existing successor=%s",
  async (existing) => {
    // given
    const { repo } = await fixture(date, false)
    const add = (text: string) => applyFactsBatch(repo, { batchId: randomUUID(), records: [note(text)] }, AUTHOR)
    await add("Old note")
    const batch = mixed("New fact")
    const recovery = await killWriter(repo, "facts commit", { batch })
    if (!recovery) throw Error("missing plan")
    expect(await repo.show("HEAD", path)).toContain("New fact")
    await unlink(join(repo.dir, path))
    await repo.commitWrite([path], "retire month", AUTHOR)
    if (existing) await add("Another")
    // when
    await applyFactsBatch(repo, batch, AUTHOR, { recovery })
    await add("Successor")
    // then
    const live = (await repo.lsTree("HEAD")).filter((name) => name.startsWith("notes/facts/"))
    expect(live).toEqual(["notes/facts/2026-12-2.md"])
    const body = await repo.show("HEAD", "notes/facts/2026-12-2.md")
    expect(body).toContain("Successor")
    expect(body).not.toContain("Old note")
    expect(body).not.toContain("New fact")
    if (existing) expect(body).toContain("Another")
  },
)

test("S6 replay of a released mixed batch keeps the original reinforcement count", async () => {
  // given
  const { repo } = await fixture(date, false)
  const person = (text: string) => ({ scope: "person" as const, date, text, person: { name: "Mina", aliases: [] } })
  const batch = { ...mixed(""), records: [person("Mina reviews changes")] }
  const people = { enabled: true, maxEntries: 40, maxEntryChars: 200 }
  const recovery = await planReleased(repo, batch, people)
  const apply = () => applyFactsBatch(repo, batch, AUTHOR, { recovery, people })
  const first = await apply()
  if (first.outcome !== "committed") throw Error("missing receipt")
  await applyFactsBatch(repo, { batchId: randomUUID(), records: [person("Mina knows Rust")] }, AUTHOR, { people })
  const before = await repo.show("HEAD", "people/mina/observations.md")
  // when
  for (let i = 0; i < 2; i++) expect(await apply()).toMatchObject({ outcome: "committed", sha: first.sha })
  // then
  expect(before).toContain("Mina reviews changes")
  expect(before).toContain("Mina knows Rust")
  expect(await repo.show("HEAD", "people/mina/observations.md")).toBe(before)
})
