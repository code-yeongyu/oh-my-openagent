import { expect, onTestFinished, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  GitMemoryRepo,
  MemoryBlockCache,
  changeLedger,
  decideCommand,
  buildIdentityPaths,
  readLedger,
  applyFactsBatch,
  type FactsApplyRecovery,
  AGREEMENTS_LOG_PATH,
  AGREEMENTS_PATH,
} from "@oh-my-opencode/memory-core"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { memorySettings } from "./memory.test-support"
import { createMemoryPromptHandler } from "./prompt"
import { beforeAgentStart, dispatchEvent, eventContext, fixture, liveBranch } from "./prompt.test-support"
import { createMemoryNoticeInputs } from "./wiring-notice-inputs"
import { applyFactsWithRetries } from "./facts-batch-apply"

test.each(["observation", "descendants"])("S5 retry after a receipt and later %s", async (scenario) => {
  // given
  const root = await mkdtemp(join(tmpdir(), "receipt-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const identity = { id: "a", safeSlug: "a", paths: buildIdentityPaths(root, "a") }
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: "a" })
  const picture = "---\ndescription: Agreements\n---\n- [global] Build <!-- id: 1111111111; n: 2 -->\n"
  await repo.init({ seedFiles: [{ relativePath: AGREEMENTS_PATH, content: picture }] })
  const date = "2026-12-01"
  const batchId = randomUUID()
  const observation = (text: string) => ({
    scope: "person" as const,
    person: { name: "Mina", aliases: [] },
    text,
    date,
  })
  const records =
    scenario === "observation"
      ? [observation("Mina reviews changes")]
      : [{ scope: "project" as const, text: "Fact one", date }]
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
  const people = { enabled: true, maxEntries: 40, maxEntryChars: 200 }
  const saved: FactsApplyRecovery[] = []
  const result = await applyFactsBatch(repo, batch, author, {
    people,
    publishRecovery: async (plan) => {
      saved.push(plan)
    },
  })
  const applyRecovery = saved[0]
  if (!applyRecovery || result.outcome !== "committed") throw Error("missing commit")
  expect(applyRecovery.paths.some((p) => [AGREEMENTS_LOG_PATH, AGREEMENTS_PATH].includes(p.path))).toBe(false)
  const note = scenario === "observation" ? "people/mina/observations.md" : "notes/facts/2026-12.md"
  if (scenario === "observation") {
    await applyFactsBatch(repo, { batchId: randomUUID(), records: [observation("Mina knows Rust")] }, author, {
      people,
    })
  } else {
    await writeFile(join(repo.dir, AGREEMENTS_LOG_PATH), "")
    await writeFile(join(repo.dir, AGREEMENTS_PATH), picture)
    await repo.commitWrite([AGREEMENTS_PATH, AGREEMENTS_LOG_PATH], "commit older ledger", author)
    await writeFile(join(repo.dir, note), (await repo.show("HEAD", note)).replace("Fact one", "Fact two"))
    await repo.commitWrite([note], "replace fact", author)
  }
  const head = await repo.head()
  const current = await repo.show("HEAD", note)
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
      people,
      withWriterLock: (fn) => fn(),
    })
  // when
  for (let attempt = 0; attempt < 2; attempt++)
    expect(await retry()).toMatchObject({ outcome: "committed", sha: result.sha })
  // then
  const body = await repo.show("HEAD", note)
  expect(body).toBe(current)
  expect(await repo.head()).toBe(head)
  expect((await readLedger(repo, result.sha)).rows[0]?.n).toBe(3)
  if (scenario === "observation") {
    expect(body.match(/Mina reviews changes/g)).toHaveLength(1)
    expect(body).toContain("Mina knows Rust")
    expect((await readLedger(repo)).rows[0]?.n).toBe(3)
  } else {
    expect((await repo.show(result.sha, note)).match(/Fact one/g)).toHaveLength(1)
    expect(body).toContain("Fact two")
    expect((await readLedger(repo)).rows[0]?.n).toBe(2)
  }
  expect((await repo.log()).filter((entry) => entry.trailers["Omo-Facts-Batch"] === batchId)).toHaveLength(1)
})

test("S3 a prompt pinned before retirement cannot settle the writer's stale checkout", async () => {
  // given
  const { repo, context } = await fixture()
  const writer = new GitMemoryRepo({ dir: repo.dir, agentId: "writer" })
  const author = { agentId: "writer", authorName: "Writer" }
  await changeLedger(writer, author, (ops) => decideCommand(ops, { op: "add", scope: "global", text: "Build" }, 1))
  const id = (await readLedger(repo)).rows[0]?.id
  if (!id) throw Error("missing Build")
  const pinned = await repo.head()
  const pi = new FakeExtensionAPI()
  const input = createMemoryNoticeInputs({
    resolveContext: () => context,
    loadSettings: () => memorySettings(),
    appendEntry: () => undefined,
  })
  let stale = ""
  const cached: (string | null)[] = []
  let delivered = false
  pi.on(
    "before_agent_start",
    createMemoryPromptHandler({
      resolveContext: () => context,
      createRepo: () => repo,
      cache: new MemoryBlockCache(),
      resolveAgreementsNotice: async (proxy, session, identity) => {
        writer.pathState.writeIndexIfIdentity = async () => {
          throw Error("cut after HEAD")
        }
        await changeLedger(writer, author, (ops) => decideCommand(ops, { op: "retire", id }, 2))
        stale = await writer.status()
        cached.push(await proxy.head())
        const result = await input.resolveAgreementsNotice(proxy, session, identity)
        delivered = true
        return result
      },
    }),
  )
  // when
  const turn = await dispatchEvent(pi, beforeAgentStart("base"), eventContext("pinned", liveBranch(1)))
  // then
  expect(turn?.systemPrompt).toContain("Build")
  expect(delivered).toBe(true)
  expect(cached).toEqual([pinned])
  expect(stale.trim()).not.toBe("")
  expect(await repo.status()).toBe(stale)
  expect((await readLedger(repo)).retired).toMatchObject([{ id }])
  await applyFactsBatch(
    repo,
    { batchId: randomUUID(), records: [{ scope: "project", date: "2026-12-01", text: "After" }] },
    author,
  )
  expect((await repo.status()).trim()).toBe("")
  expect((await readLedger(repo)).retired).toMatchObject([{ id }])
})
