import { expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mkdtemp, rm, writeFile } from "../fs/resilient"
import { GitMemoryRepo } from "../git"
import { readLedger } from "../agreements/ledger"
import { AGREEMENTS_LOG_PATH, line } from "../agreements/ops"
import { AGREEMENTS_PATH } from "../agreements/types"
import { planFactsMutation } from "./mutation-plan"
import { applyFactsRecovery } from "./recovery"
import { isUnappliedStaleFactsRecovery } from "./recovery-ownership"
import { validateFactsRecovery } from "./extraction"

const author = { agentId: "facts", authorName: "Fixture" }
const id = "1111111111"
const date = "2026-01-01"
const header = "---\ndescription: Agreements\n---\n"
const before = header + "- [project] Build <!-- id: 1111111111; by: human; n: 2 -->\n"
const source = { sessionId: "s", messageId: "one", sentAt: "2026-01-01T12:00:00Z" }

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "agreement-crash-"))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const repo = new GitMemoryRepo({ dir, agentId: author.agentId })
  await repo.init({ seedFiles: [{ relativePath: AGREEMENTS_PATH, content: before }] })
  const batch = {
    batchId: randomUUID(),
    records: [],
    agreements: [
      { action: "reaffirm" as const, id, date, source },
      { action: "propose-retire" as const, id, date, source, reason: "Obsolete" },
    ],
  }
  const plan = await planFactsMutation(repo, batch, undefined)
  validateFactsRecovery(plan, batch)
  return { plan, repo }
}

test.each([0, 1, 2, 3, 4])("3.11 restart after %i setters with a persisted two-file plan", async (steps) => {
  // given
  const { repo, plan } = await fixture()
  const order = [
    ...plan.paths.map((entry) => () => repo.pathState.setIndex(entry.path, entry.post.index)),
    ...plan.paths.map((entry) => () => repo.pathState.writeWorktree(entry.path, entry.post.worktree)),
  ]
  expect(order).toHaveLength(4)
  for (const set of order.slice(0, steps)) await set()
  // when
  const restart = new GitMemoryRepo({ dir: repo.dir, agentId: author.agentId })
  const result = await applyFactsRecovery(restart, plan, 2, author)
  const head = await restart.head()
  await applyFactsRecovery(restart, plan, 2, author)
  // then
  expect(result).toMatchObject({ outcome: "committed", affectedPaths: [AGREEMENTS_LOG_PATH, AGREEMENTS_PATH] })
  expect(await restart.head()).toBe(head)
  expect((await restart.status()).trim()).toBe("")
  const view = await readLedger(restart)
  expect(view.ops.map((op) => op.op)).toEqual(["seen", "breach", "propose"])
  expect(view.rows).toMatchObject([{ id, n: 3, by: "human", proposal: { reason: "Obsolete" } }])
  expect(view.picture?.match(/<!-- agreement-event:/g)).toHaveLength(2)
})

test("3.11 combine all markers and receipts before intake, preserve physical log bytes and unmarked human rows", async () => {
  // given
  const { repo, plan } = await fixture()
  const remote = line({ op: "add", id: "2222222222", scope: "global", text: "Remote", t: 3 })
  const physical = "unknown\n" + remote + "\n" + remote + "\n"
  const current =
    header +
    [
      "- [global] Forged <!-- id: 1111111111; by: human; n: 9 -->",
      "- [global] Independent <!-- id: 3333333333; by: human; n: 4 -->",
      "- [project] Pending <!-- id: 4444444444; by: agent -->",
      "<!-- agreement-id: 4444444444 -->",
      "<!-- agreement-event: " + "f".repeat(64) + " -->",
      "",
    ].join("\n")
  await writeFile(join(repo.dir, AGREEMENTS_LOG_PATH), physical)
  await writeFile(join(repo.dir, AGREEMENTS_PATH), current)
  await repo.commitWrite([AGREEMENTS_LOG_PATH, AGREEMENTS_PATH], "remote", author)
  // when
  expect(await isUnappliedStaleFactsRecovery(repo, plan)).toBe(false)
  const result = await applyFactsRecovery(repo, plan, 2, author)
  // then
  expect(result.outcome).toBe("committed")
  const view = await readLedger(repo)
  expect(view.log?.startsWith(physical)).toBe(true)
  expect(view.rows.map((row) => row.text)).toEqual(["Build", "Remote", "Independent"])
  expect(view.picture).toContain("Pending")
  expect(view.picture?.match(/<!-- agreement-event:/g)).toHaveLength(3)
  expect(view.ops.filter((op) => op.op === "used")).toEqual([])
})

test("3.10 recovery repeats the union if a worktree setter loses ownership", async () => {
  // given
  const { repo, plan } = await fixture()
  const original = repo.pathState.writeWorktreeIfIdentity.bind(repo.pathState)
  repo.pathState.writeWorktreeIfIdentity = async (path, expected, post) => {
    repo.pathState.writeWorktreeIfIdentity = original
    await writeFile(join(repo.dir, AGREEMENTS_LOG_PATH), line({ op: "ack", t: 4, id, keys: [], seen: 2 }) + "\n")
    return original(path, expected, post)
  }
  // when
  const result = await applyFactsRecovery(repo, plan, 2, author)
  // then
  expect(result.outcome).toBe("committed")
  expect((await readLedger(repo)).rows[0]?.n).toBe(1)
})
