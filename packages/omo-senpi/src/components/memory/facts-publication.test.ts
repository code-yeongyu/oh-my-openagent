import { expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  GitMemoryRepo,
  buildIdentityPaths,
  readLedger,
  planFactsMutation,
  applyFactsRecovery,
  AGREEMENTS_LOG_PATH,
  AGREEMENTS_PATH,
} from "@oh-my-opencode/memory-core"
import { applyFactsWithRetries } from "./facts-batch-apply"

test("3b a receipt survives but its ordinary fact and breach are missing at HEAD", async () => {
  // given
  const root = await mkdtemp(join(tmpdir(), "receipt-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const identity = { id: "a", safeSlug: "a", paths: buildIdentityPaths(root, "a") }
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: "a" })
  const picture = "---\ndescription: Agreements\n---\n- [global] Build <!-- id: 1111111111; n: 2 -->\n"
  await repo.init({ seedFiles: [{ relativePath: AGREEMENTS_PATH, content: picture }] })
  const date = "2026-12-01"
  const batchId = randomUUID()
  const records = [{ scope: "project" as const, text: "Fact one", date }]
  const agreements = [
    {
      action: "reaffirm" as const,
      id: "1111111111",
      date,
      source: { sessionId: "s", messageId: "m", sentAt: date + "T12:00:00Z" },
    },
  ]
  const batch = { batchId, records, agreements }
  const author = { agentId: "a", authorName: "A" }
  const applyRecovery = await planFactsMutation(repo, batch, undefined)
  await applyFactsRecovery(repo, applyRecovery, 2, author, { batch })
  const note = applyRecovery.paths.find((p) => p.path !== AGREEMENTS_PATH && p.path !== AGREEMENTS_LOG_PATH)?.path
  if (!note) throw Error("missing path")
  await writeFile(join(repo.dir, note), (await repo.show("HEAD", note)).replace("Fact one", "Fact two"))
  await writeFile(join(repo.dir, AGREEMENTS_LOG_PATH), "")
  await writeFile(join(repo.dir, AGREEMENTS_PATH), picture)
  await repo.commitWrite([note, AGREEMENTS_PATH, AGREEMENTS_LOG_PATH], "stale sync", author)
  const retry = () =>
    applyFactsWithRetries({
      runDir: root,
      repo,
      records,
      agreements,
      identity,
      ledger: {
        version: 1,
        kind: "facts",
        batchId,
        queued: [],
        applyRecovery,
        runId: "run",
        startedAt: date,
        hardDeadlineAt: 0,
        terminationGraceMs: 0,
        deadlineAt: 0,
      },
      people: { enabled: false, maxEntries: 40, maxEntryChars: 200 },
      withWriterLock: (fn) => fn(),
    })
  // when
  await retry()
  await retry()
  // then
  const body = await repo.show("HEAD", note)
  expect(body.match(/Fact one/g)).toHaveLength(1)
  expect(body).toContain("Fact two")
  expect((await readLedger(repo)).rows[0]?.n).toBe(3)
  expect((await repo.log()).filter((entry) => entry.trailers["Omo-Facts-Batch"] === batchId)).toHaveLength(1)
})
