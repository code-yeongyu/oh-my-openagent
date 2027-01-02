import { expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { decideCommand } from "../agreements/decide"
import { changeLedger, readLedger } from "../agreements/ledger"
import { unstageHeldList, killWriter } from "../agreements/devices.test-support"
import { AGREEMENTS_LOG_PATH, AGREEMENTS_PATH, ledgerPaths } from "../agreements/types"
import { GitMemoryRepo } from "../git"
import { applyFactsBatch } from "./extraction"
import { factsRecordsHash, planFactsMutation } from "./mutation-plan"
import { findFactsBatchReceipt } from "./recovery"
import { isUnappliedStaleFactsRecovery } from "./recovery-ownership"

const author = { agentId: "fixture", authorName: "Fixture" }
const id = "1111111111"
const date = "2026-01-01"
const source = { sessionId: "s", messageId: "m", sentAt: date + "T01:00:00Z" }
const initial = "---\ndescription: Agreements\n---\n- [global] Ask <!-- id: 1111111111; n: 2 -->\n"
const note = { scope: "project", text: "Local", date } as const

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "joined-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const repo = new GitMemoryRepo({ dir, agentId: author.agentId })
  await repo.init({ seedFiles: [{ relativePath: AGREEMENTS_PATH, content: initial }] })
  const batch = {
    batchId: randomUUID(),
    records: [note],
    agreements: [{ action: "reaffirm" as const, id, date, source }],
  }
  const plan = await planFactsMutation(repo, batch, undefined)
  const path = plan.paths.find((entry) => !ledgerPaths.includes(entry.path))?.path
  if (!path) throw new Error("missing project note")
  return { repo, batch, plan, path }
}

test.each([false, true])("S6 recover v5.1.206/207 picture without sentAt after sync, migrated=%s", async (migrated) => {
  // given
  const { repo, plan, batch } = await fixture()
  const old = {
    ...batch,
    records: [],
    agreements: [{ action: "reaffirm" as const, id, date, source: { sessionId: "s", messageId: "m" } }],
  }
  const ev = "c".repeat(64)
  const picture = initial.replace("n: 2", "n: 3") + "- [global] No deploy\n<!-- agreement-event: " + ev + " -->\n"
  const pre = await repo.pathState.capture(AGREEMENTS_PATH)
  const oid = await repo.pathState.hashWorktreeBlob(picture, true)
  const path = {
    path: AGREEMENTS_PATH,
    pre,
    post: { index: { mode: "100644", oid }, worktree: { kind: "file", mode: 0o600, oid } },
  } as const
  const recovery = {
    version: 1 as const,
    headBeforeApply: plan.headBeforeApply,
    people: null,
    batchId: batch.batchId,
    agreementEventVersion: 1 as const,
    recordsHash: factsRecordsHash([], old.agreements),
    paths: [path],
  }
  if (migrated) {
    await changeLedger(repo, author, (ops) => decideCommand(ops, { op: "add", text: "Remote", scope: "global" }, 5))
    await repo.pathState.setIndex(path.path, path.post.index)
  } else {
    await writeFile(join(repo.dir, "other"), "unrelated")
    await repo.commitWrite(["other"], "other", author)
  }
  // when
  const stale = await isUnappliedStaleFactsRecovery(repo, recovery)
  if (migrated) await unstageHeldList(repo, () => applyFactsBatch(repo, old, author, { recovery }))
  const result = await applyFactsBatch(repo, old, author, { recovery })
  // then
  expect(stale).toBe(false)
  expect(result.outcome).toBe("committed")
  expect(await findFactsBatchReceipt(repo, batch.batchId)).toBeDefined()
  const view = await readLedger(repo)
  expect(view.rows.find((r) => r.id === id)?.n).toBe(3)
  expect(view.rows.map((r) => r.text)).toContain("No deploy")
  expect(view.picture).toContain(ev)
  if (migrated) expect(view.rows.map((r) => r.text)).toContain("Remote")
  expect(view.ops).toContainEqual({ op: "used", ev })
  expect((await repo.status()).trim()).toBe("")
})

test.each(["plan", "index note", "work note", "facts commit"])(
  "S5 resume the ordinary transaction after %s",
  async (step) => {
    // given
    const { repo, batch, path } = await fixture()
    await applyFactsBatch(repo, { batchId: randomUUID(), records: [{ ...note, text: "Remote" }] }, author)
    const recovery = await killWriter(repo, step, { batch })
    if (!recovery) throw Error("missing ordinary recovery")
    expect(recovery.paths.map((p) => p.path)).toEqual([path])
    // when
    const result = await applyFactsBatch(repo, batch, author, { recovery })
    // then
    expect(result.outcome).toBe("committed")
    expect((await readLedger(repo)).rows[0]?.n).toBe(3)
    const content = await readFile(join(repo.dir, path), "utf8")
    expect(content).toContain("Remote")
    expect(content.match(/Local/g)).toHaveLength(1)
    expect(await findFactsBatchReceipt(repo, batch.batchId)).toBeDefined()
    expect((await repo.status()).trim()).toBe("")
  },
)

test("S5 a person's note waits while the agreement lands without the receipt", async () => {
  // given
  const { repo, batch, path } = await fixture()
  await applyFactsBatch(repo, { batchId: randomUUID(), records: [{ ...note, text: "Remote" }] }, author)
  const recovery = await killWriter(repo, "plan", { batch })
  if (!recovery) throw Error("missing ordinary recovery")
  const file = join(repo.dir, path)
  const remote = await readFile(file, "utf8")
  await writeFile(file, remote + "Mine\n")
  // when
  const result = await applyFactsBatch(repo, batch, author, { recovery })
  // then
  expect((await readLedger(repo)).rows[0]?.n).toBe(3)
  expect(result.outcome).toBe("parent_dirty")
  expect(await readFile(file, "utf8")).toBe(remote + "Mine\n")
  expect(await findFactsBatchReceipt(repo, batch.batchId)).toBeUndefined()
  await writeFile(file, remote)
  await applyFactsBatch(repo, batch, author, { recovery })
  expect(await findFactsBatchReceipt(repo, batch.batchId)).toBeDefined()
  expect((await readLedger(repo)).rows[0]?.n).toBe(3)
  expect(await readFile(file, "utf8")).toContain("Local")
})

test("S3 facts retain a committed retirement with a stale worktree", async () => {
  // given
  const { repo, batch } = await fixture()
  await changeLedger(repo, author, (ops) => decideCommand(ops, { op: "add", text: "Other", scope: "global" }, 1))
  const path = join(repo.dir, AGREEMENTS_LOG_PATH)
  const stale = await readFile(path)
  await changeLedger(repo, author, (ops) => decideCommand(ops, { op: "retire", id }, 2))
  await writeFile(path, stale)
  // when
  await applyFactsBatch(
    repo,
    { ...batch, agreements: [{ action: "new", applies: "global", date, source, text: "Later" }] },
    author,
  )
  // then
  expect((await readLedger(repo)).retired).toMatchObject([{ id }])
  expect((await repo.status()).trim()).toBe("")
})

test("S5 an edit already present at planning waits without blocking the agreement", async () => {
  // given
  const { repo, batch, path } = await fixture()
  await applyFactsBatch(repo, { batchId: randomUUID(), records: [{ ...note, text: "Remote" }] }, author)
  const file = join(repo.dir, path)
  const remote = await readFile(file, "utf8")
  await writeFile(file, remote + "Mine\n")
  // when
  expect((await applyFactsBatch(repo, batch, author)).outcome).toBe("parent_dirty")
  // then
  expect((await readLedger(repo)).rows[0]?.n).toBe(3)
  expect(await findFactsBatchReceipt(repo, batch.batchId)).toBeUndefined()
  expect(await readFile(file, "utf8")).toBe(remote + "Mine\n")
  await writeFile(file, remote)
  await applyFactsBatch(repo, batch, author)
  expect(await readFile(file, "utf8")).toContain("Local")
  expect(await findFactsBatchReceipt(repo, batch.batchId)).toBeDefined()
})

test("S5 the receipt prevents doubling identical facts on retry", async () => {
  // given
  const { repo, batch, path } = await fixture()
  const add = async (texts: string[]) =>
    applyFactsBatch(repo, { batchId: randomUUID(), records: texts.map((text) => ({ ...note, text })) }, author)
  await add(["Local", "Existing", "Local"])
  const input = { ...batch, records: [note, note] }
  const recovery = await killWriter(repo, "facts commit", { batch: input })
  if (!recovery) throw Error("missing ordinary recovery")
  await add(["Remote"])
  // when
  await applyFactsBatch(repo, input, author, { recovery })
  await applyFactsBatch(repo, input, author, { recovery })
  // then
  const body = await repo.show("HEAD", path)
  expect(body.match(/Local/g)).toHaveLength(4)
  expect(body.match(/Remote/g)).toHaveLength(1)
  expect(body).toContain("Existing")
})
