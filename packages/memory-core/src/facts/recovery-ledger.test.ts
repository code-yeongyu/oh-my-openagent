import { expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mkdtemp, rm, writeFile } from "../fs/resilient"
import { GitMemoryRepo } from "../git"
import { sourceEventKey } from "../agreements/events"
import { releasedAgreementId } from "../agreements/format"
import { renderChange, ledgerInput } from "../agreements/images"
import { renderAgreementsTarget } from "./agreements-target"
import { readLedger } from "../agreements/ledger"
import { AGREEMENTS_LOG_PATH, line } from "../agreements/ops"
import { AGREEMENTS_PATH, DEFAULT_AGREEMENTS_POLICY, ledgerPaths } from "../agreements/types"
import { applyFactsBatch } from "./extraction"
import { killWriter } from "../agreements/devices.test-support"

const author = { agentId: "facts", authorName: "Fixture" }
const id = "1111111111"
const date = "2026-01-01"
const header = "---\ndescription: Agreements\n---\n"
const before = header + "- [project] Build <!-- id: 1111111111; by: human; n: 2 -->\n"
const source = { sessionId: "s", messageId: "one", sentAt: "2026-01-01T12:00:00Z" }
const receipts = [id, releasedAgreementId("Build")].map((key) => sourceEventKey(key, source))

async function fixture(initial?: { picture: string; log: string }) {
  const dir = await mkdtemp(join(tmpdir(), "agreement-crash-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const repo = new GitMemoryRepo({ dir, agentId: author.agentId })
  const seedFiles = [{ relativePath: AGREEMENTS_PATH, content: initial?.picture ?? before }]
  if (initial) seedFiles.push({ relativePath: AGREEMENTS_LOG_PATH, content: initial.log })
  await repo.init({ seedFiles })
  const batch = {
    batchId: randomUUID(),
    records: [],
    agreements: [
      { action: "reaffirm" as const, id, date, source },
      { action: "propose-retire" as const, id, date, source, reason: "Obsolete" },
    ],
  }
  return { batch, repo }
}

test.each(["HEAD", ...ledgerPaths.flatMap((path) => ["index " + path, "work " + path])])(
  "S2/S5 restart after %s with a committed ledger receipt",
  async (step) => {
    // given
    const { repo, batch } = await fixture()
    await killWriter(repo, step, { batch })
    const head = await repo.head()
    const committed = await readLedger(repo)
    // when
    const restart = new GitMemoryRepo({ dir: repo.dir, agentId: author.agentId })
    const result = await applyFactsBatch(restart, batch, author)
    expect(await restart.head()).toBe(head)
    const replay = await applyFactsBatch(restart, { ...batch, batchId: randomUUID() }, author)
    // then
    expect(result).toMatchObject({
      outcome: "committed",
      sha: head,
      affectedPaths: [AGREEMENTS_LOG_PATH, AGREEMENTS_PATH],
    })
    expect(replay.outcome).toBe("no_facts")
    expect(await restart.head()).toBe(head)
    expect((await restart.status()).trim()).toBe("")
    const view = await readLedger(restart)
    expect(view.ops).toEqual(committed.ops)
    expect(view.ops.map((op) => op.op)).toEqual(["seen", "breach", "used", "used", "propose"])
    expect(view.ops.flatMap((op) => (op.op === "used" ? [op.ev] : [])).sort()).toEqual(receipts.toSorted())
    expect(view.rows).toMatchObject([{ id, n: 3, by: "human", proposal: { reason: "Obsolete" } }])
    expect(view.picture?.match(/<!-- agreement-event:/g)).toHaveLength(2)
  },
)

test("S1 combine marked rows and receipts before intake, preserve physical log bytes and unmarked human rows", async () => {
  // given
  const { repo, batch } = await fixture()
  await applyFactsBatch(repo, batch, author)
  const prior = await readLedger(repo)
  const remote = line({ op: "add", id: "2222222222", scope: "global", text: "Remote", t: 3 })
  const physical = "unknown\n" + remote + "\n" + remote + "\n" + prior.log
  const current =
    header +
    [
      "- [global] Forged <!-- id: 1111111111; by: human; n: 9 -->",
      "- [global] Independent <!-- id: 3333333333; by: human; n: 4 -->",
      "- [project] Pending <!-- id: 4444444444; by: agent; log: s -->",
      "<!-- agreement-event: " + "f".repeat(64) + " -->",
      "",
    ].join("\n")
  await writeFile(join(repo.dir, AGREEMENTS_LOG_PATH), physical)
  await repo.commitWrite([AGREEMENTS_LOG_PATH], "remote", author)
  await writeFile(join(repo.dir, AGREEMENTS_PATH), current)
  // when
  const result = await applyFactsBatch(repo, { ...batch, batchId: randomUUID() }, author)
  // then
  expect(result.outcome).toBe("no_facts")
  const view = await readLedger(repo)
  expect(view.log?.startsWith(physical)).toBe(true)
  expect(view.rows.map((row) => row.text)).toEqual(["Forged", "Remote", "Independent"])
  expect(view.picture).toContain("Pending")
  expect(view.picture?.match(/<!-- agreement-event:/g)).toHaveLength(3)
  expect(view.ops.flatMap((op) => (op.op === "used" ? [op.ev] : [])).sort()).toEqual(
    [...receipts, "f".repeat(64)].sort(),
  )
})

test("S3 the next write takes the union if a worktree setter loses ownership", async () => {
  // given
  const { repo, batch } = await fixture()
  const original = repo.pathState.writeWorktreeIfIdentity.bind(repo.pathState)
  repo.pathState.writeWorktreeIfIdentity = async (path, expected, post) => {
    repo.pathState.writeWorktreeIfIdentity = original
    await writeFile(join(repo.dir, AGREEMENTS_LOG_PATH), line({ op: "ack", t: 4, id, keys: [], shown: 2 }) + "\n")
    return original(path, expected, post)
  }
  // when
  const result = await applyFactsBatch(repo, batch, author)
  await applyFactsBatch(repo, { ...batch, batchId: randomUUID() }, author)
  // then
  expect(result.outcome).toBe("committed")
  expect((await readLedger(repo)).rows[0]?.n).toBe(1)
})

const text = "Wait [until 2099-01-01]"
const literal = releasedAgreementId(text)
const hit = (id: string, sessionId = source.sessionId) => ({
  action: "reaffirm" as const,
  id,
  date,
  source: { ...source, sessionId },
})

test.each([
  ["seed 16 literal first", [hit(literal), hit(id)], 1],
  ["seed 41 structured first", [hit(id), hit(literal)], 0],
  ["fork replay", [hit(id), hit(id, "fork"), hit(literal, "fork")], 1],
] as const)("H6d %s across a batch, single saves and a restart after HEAD", async (_, calls, expected) => {
  // given
  const start = renderChange(
    { log: undefined, picture: undefined },
    {
      ops: [
        { op: "seen", id: literal, t: 0, scope: "global", text, by: "human", n: 0 },
        { op: "add", id, t: 1, scope: "global", text },
      ],
    },
  )
  const agreements = [...calls]
  const batch = { batchId: randomUUID(), records: [], agreements }
  const { repo } = await fixture(start)
  // when
  const singles = agreements.reduce(
    (before, call) => renderAgreementsTarget(before, [call], DEFAULT_AGREEMENTS_POLICY).images ?? before,
    start,
  )
  await killWriter(repo, "HEAD", { batch })
  const head = await repo.head()
  const restart = new GitMemoryRepo({ dir: repo.dir, agentId: author.agentId })
  await applyFactsBatch(restart, batch, author)
  const replay = await applyFactsBatch(restart, { ...batch, batchId: randomUUID() }, author)
  // then
  const view = await readLedger(restart)
  expect(view.log).toBe(singles.log)
  expect(view.picture).toBe(singles.picture)
  expect(ledgerInput(view).migration).toEqual([])
  expect(view.rules.get(id)?.n).toBe(1)
  expect(view.rules.get(literal)?.n).toBe(expected)
  expect(replay.outcome).toBe("no_facts")
  expect(await restart.head()).toBe(head)
  expect((await restart.status()).trim()).toBe("")
})
