import { expect, test } from "bun:test"
import { mkdir, writeFile, readFile } from "node:fs/promises"
import { join } from "node:path"
import {
  AGREEMENTS_PATH,
  GitMemoryRepo,
  readLedger,
  parseFactsExtractionJsonl,
  sourceEventKey,
  ended,
  type planFactsMutation,
  type AgreementExtractionRecord,
} from "@oh-my-opencode/memory-core"
import { FactsExtractorRunner, fixture, runnerOptions } from "./facts-runner.test-support"
import { writeRunJsonAtomic } from "./worker/run-artifacts"

const {
  planFactsMutation: planReleased,
}: {
  planFactsMutation: typeof planFactsMutation
} = require("../../../../memory-core/src/facts/fixtures/released-planner.mjs")

test.each(["alone", "mixed", "Verify", "Ask"])(
  "restart applies a released plan with literal wording: %s",
  async (kind) => {
    // given
    const { root, identity, queue } = await fixture()
    const [queued] = await queue.listPending()
    if (!queued) throw Error("missing fixture")
    const reword = kind === "Verify" || kind === "Ask"
    const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
    const suffix = ' [about "docs"] [except "draft"] [until 2099-01-01]'
    const id = "1234567890"
    const content =
      "---\ndescription: Rules\n---\n" +
      (reword
        ? `- [global] ${kind}${suffix} <!-- id: ${id}; by: agent; n: 1; since: 2026-08-01; last: 2026-08-11; status: active -->\n`
        : "")
    await repo.init({ seedFiles: [{ relativePath: AGREEMENTS_PATH, content }] })
    const runId = "released"
    const batchId = "11111111-1111-4111-8111-111111111112"
    const runDir = join(identity.paths.facts, "runs", runId)
    await mkdir(runDir, { recursive: true })
    const date = "2026-08-10"
    const source = { sessionId: queued.sessionId, messageId: "m1" }
    const text = reword ? "Confirm" + suffix : "Check" + suffix.replace("docs", "A\u200bB")
    const record: AgreementExtractionRecord = reword
      ? { action: "reaffirm", id, date, text, source }
      : { action: "new", applies: "global", text, date, source }
    const fact = kind === "mixed" ? JSON.stringify({ scope: "project", text: "Build output", date }) : ""
    const applyRecovery = await planReleased(
      repo,
      { batchId, records: parseFactsExtractionJsonl(fact), agreements: [record] },
      undefined,
    )
    await writeRunJsonAtomic(join(runDir, "facts-payload.json"), {
      version: 1,
      identity: identity.id,
      today: date,
      knownPeople: [],
      primaryHuman: { slug: "human", aliases: [] },
      entries: [queued],
    })
    await writeFile(join(runDir, "extraction.jsonl"), fact)
    await writeFile(join(runDir, "agreements.jsonl"), JSON.stringify(record))
    await writeRunJsonAtomic(join(runDir, "ledger.json"), {
      version: 1,
      runId,
      batchId,
      kind: "facts",
      applyRecovery,
      queued: [{ conversationId: queued.conversationId, ...queued.range }],
    })
    await writeRunJsonAtomic(join(runDir, "outcome.json"), { runId, timedOut: false, childExit: { code: 0 } })
    // when
    await new FactsExtractorRunner(runnerOptions(root, identity, queue, "empty")).reconcilePending()
    // then
    expect(await queue.listPending()).toHaveLength(0)
    const { rows, picture, ops } = await readLedger(repo)
    expect(rows.map((row) => row.text)).toEqual([text])
    const [row] = rows
    if (!row) throw Error("missing agreement")
    expect(row.n).toBe(reword ? 2 : 1)
    expect(ended(row, Date.parse("2100-01-01"))).toBe(false)
    expect(picture).toContain(sourceEventKey(row.id, source))
    expect(ops.filter((o) => o.op === "seen")).toHaveLength(1)
    if (fact) expect(await readFile(join(repo.dir, "notes/facts/2026-08.md"), "utf8")).toContain("Build output")
    expect(await repo.status()).toBe("")
  },
)

test("#given a released extraction without a plan #when the parent restarts #then the whole conversation runs again", async () => {
  // given
  const { root, identity, queue } = await fixture()
  const [queued] = await queue.listPending()
  if (!queued) throw Error("missing conversation")
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  await repo.init({ seedFiles: [{ relativePath: AGREEMENTS_PATH, content: "---\ndescription: Rules\n---\n" }] })
  const runId = "released"
  const dir = join(identity.paths.facts, "runs", runId)
  await mkdir(dir, { recursive: true })
  const date = "2026-08-10"
  const entries = queued.entries.map((entry) => {
    if (entry.kind !== "user") return entry
    const { sent_at: _time, ...row } = entry
    return row
  })
  await writeRunJsonAtomic(join(dir, "facts-payload.json"), {
    version: 1,
    agreementEventVersion: 1,
    identity: identity.id,
    today: date,
    knownPeople: [],
    primaryHuman: { slug: "human", aliases: [] },
    entries: [{ ...queued, entries }],
    agreements: [],
  })
  await writeRunJsonAtomic(join(dir, "ledger.json"), {
    version: 1,
    runId,
    batchId: crypto.randomUUID(),
    kind: "facts",
    queued: [{ conversationId: queued.conversationId, ...queued.range }],
  })
  await writeRunJsonAtomic(join(dir, "outcome.json"), { runId, timedOut: false, childExit: { code: 0 } })
  await writeFile(
    join(dir, "agreements.jsonl"),
    JSON.stringify({
      action: "new",
      applies: "project",
      text: "Use Bun",
      date,
      source: { sessionId: queued.sessionId, messageId: "m1" },
    }),
  )
  await writeFile(join(dir, "extraction.jsonl"), JSON.stringify({ scope: "project", text: "Old extraction", date }))
  // when
  const runner = new FactsExtractorRunner(runnerOptions(root, identity, queue, "fact"))
  await runner.reconcilePending()
  // then
  expect(await queue.listPending()).toEqual([queued])
  expect((await runner.launchPending()).status).toBe("committed")
  expect(await queue.listPending()).toHaveLength(0)
  expect((await readLedger(repo)).rows).toHaveLength(0)
  const facts = await readFile(join(repo.dir, "notes/facts/2026-08.md"), "utf8")
  expect(facts).not.toContain("Old extraction")
  expect(facts).toContain("fixture consumed 1 queue entries")
})
