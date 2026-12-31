import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  buildDefaultSeedFiles,
  GitMemoryRepo,
  TranscriptJournal,
  parseAgreementRecordsJsonl,
  projectTranscriptEntries,
  type FactsPayload,
  parseFactsExtractionJsonl,
  readLedger,
  planFactsMutation,
  proposalId,
  renderClaimReceipt,
} from "@oh-my-opencode/memory-core"

import { FactsExtractorRunner, fixture, runnerOptions } from "./facts-runner.test-support"
import { writeRunJsonAtomic } from "./worker/run-artifacts"

test.each(["ordinary-missing", "ordinary-older", "unplanned", "planned", "rechecked", "filtered", "withdrawn"])(
  "reconcile finishes a %s run and keeps the plan it finds",
  async (stage) => {
    // given
    const ordinary = stage.startsWith("ordinary-")
    const { root, identity, queue } = await fixture()
    const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
    await repo.init({ seedFiles: buildDefaultSeedFiles() })
    const runId = "facts-recovery"
    const batchId = "11111111-1111-4111-8111-111111111111"
    const runDir = join(identity.paths.facts, "runs", runId)
    await mkdir(runDir, { recursive: true })
    const [queued] = await queue.listPending()
    if (!queued) throw new Error("missing queue entry")
    const entries = ["A", "B"].flatMap((id) => [
      { kind: "assistant", source_message_id: id, text: id },
      {
        kind: "user",
        source_message_id: id + "-reply",
        previous_message_id: id,
        text: "ok",
        origin: id === "A" ? "agent" : "person",
      },
    ])
    if (stage === "unplanned" || stage === "withdrawn") {
      const journal = new TranscriptJournal({ journalDir: join(identity.paths.transcripts, queued.conversationId) })
      await journal.reconcile([
        { kind: "assistant", messageId: "B", textBlocks: ["B"] },
        { kind: "user", messageId: "B-reply", previous_message_id: "B", text: "ok", origin: "person" },
      ])
    }
    const legacy = [
      { kind: "assistant", source_message_id: "C", text: "C" },
      { kind: "user", source_message_id: "C-reply", text: "ok" },
    ]
    await writeRunJsonAtomic(join(runDir, "facts-payload.json"), {
      entries: [{ ...queued, entries: stage === "planned" ? legacy : [...entries, ...legacy] }],
    })
    const facts = (stage === "planned" || ordinary ? ["C"] : ["A", "B", "C"]).map((id) => ({
      scope: "project",
      text: "Decision " + id,
      date: "2026-08-10",
      receipt: { source: "user", userQuote: "ok", approves: proposalId(id) },
    }))
    const extraction = facts.map((fact) => JSON.stringify(ordinary ? { ...fact, receipt: undefined } : fact)).join("\n")
    await writeFile(join(runDir, "extraction.jsonl"), extraction)
    const rule = {
      action: "new",
      applies: "global",
      text: "Keep fixture output",
      date: "2026-08-10",
      source: { sessionId: queued.sessionId, messageId: "C-reply", sentAt: "2026-08-10T00:00:00Z" },
    }
    const raw = ordinary ? "" : JSON.stringify(rule)
    await writeFile(join(runDir, "agreements.jsonl"), raw)
    const agreements = stage === "filtered" || stage === "withdrawn" ? [] : parseAgreementRecordsJsonl(raw)
    // A run of this version plans from the records after its own recheck, not from the extraction file.
    const records = parseFactsExtractionJsonl(extraction).map((record) =>
      stage === "withdrawn" || ((stage === "rechecked" || stage === "filtered") && record.text !== "Decision B")
        ? { ...record, receipt: { source: "agent" as const, downgraded: true as const } }
        : record,
    )
    const applyRecovery =
      stage === "unplanned" ? undefined : await planFactsMutation(repo, { batchId, records, agreements }, undefined)
    for (const path of applyRecovery?.paths ?? []) {
      expect(await repo.pathState.writeIndexIfIdentity(path.path, path.pre.index, path.post.index)).toBe(true)
    }
    await writeRunJsonAtomic(join(runDir, "ledger.json"), {
      version: 1,
      runId,
      batchId,
      kind: "facts",
      applyRecovery,
      // A rebuild after planning lost the second answer to B. Its downgrade must still stand.
      downgradedReceipts: stage === "withdrawn" ? [0, 1, 2] : undefined,
      queued: [{ conversationId: queued.conversationId, ...queued.range }],
    })
    await writeRunJsonAtomic(join(runDir, "outcome.json"), { runId, timedOut: false, childExit: { code: 0 } })

    // when an update interrupts reconciliation, a fresh process must still be able to finish the same run
    if (stage === "unplanned" || stage === "planned" || ordinary) {
      const runtime = stage === "ordinary-older" ? "recovery-only" : "missing"
      const child = Bun.spawn(
        [process.execPath, join(import.meta.dir, "facts-applied-reconcile-child.ts"), root, runtime, identity.id],
        { stderr: "pipe" },
      )
      const output = await new Response(child.stderr).text()
      expect(await child.exited, output).toBe(3)
      expect(await Bun.file(join(runDir, "final.json")).exists()).toBe(false)
      expect(await Bun.file(join(runDir, "facts-payload.json")).exists()).toBe(true)
      expect(await readFile(join(runDir, "extraction.jsonl"), "utf8")).toBe(extraction)
    }
    await new FactsExtractorRunner(runnerOptions(root, identity, queue, "empty")).reconcilePending()

    // then
    const note = await readFile(join(repo.dir, "notes/facts/2026-08.md"), "utf8")
    expect(await queue.listPending()).toHaveLength(0)
    for (const fact of facts) {
      if (ordinary) {
        expect(note).toContain(fact.text)
        continue
      }
      const expected =
        stage === "planned" || (stage !== "withdrawn" && fact.text === "Decision B")
          ? renderClaimReceipt({ source: "user", userQuote: "ok", approves: fact.receipt.approves })
          : renderClaimReceipt({ source: "agent", downgraded: true })
      expect(note).toContain(fact.text + " (source: " + expected + ")")
    }
    const head = await repo.head()
    if (!head) throw new Error("missing HEAD")
    const rules = (await readLedger(repo, head)).rows
    expect(rules.map((item) => item.text)).toEqual(stage === "planned" || stage === "rechecked" ? [rule.text] : [])
    expect(await repo.status()).toBe("")
  },
)

test("a staged agreement retains the speaker proven by the journal through recovery", async () => {
  // given
  const { root, identity, queue } = await fixture()
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  await repo.init({ seedFiles: buildDefaultSeedFiles() })
  const [queued] = await queue.listPending()
  if (!queued) throw Error("missing queue entry")
  const runId = "speaker-recovery"
  const batchId = "11111111-1111-4111-8111-111111111112"
  const runDir = join(identity.paths.facts, "runs", runId)
  await mkdir(runDir, { recursive: true })
  const sent_at = "2026-08-10T00:00:00.000Z"
  const entries = projectTranscriptEntries(
    { kind: "user", origin: "person", messageId: "m1", text: "Review files", sent_at },
    sent_at,
  )
  const payload: FactsPayload = {
    version: 1,
    identity: identity.id,
    today: "2026-08-10",
    knownPeople: [],
    primaryHuman: { slug: "human", aliases: [] },
    entries: [{ ...queued, entries }],
  }
  const raw = JSON.stringify({
    action: "new",
    date: payload.today,
    text: "Review files",
    applies: "global",
    source: { sessionId: queued.sessionId, messageId: "m1" },
  })
  await writeRunJsonAtomic(join(runDir, "facts-payload.json"), payload)
  await writeFile(join(runDir, "extraction.jsonl"), "")
  await writeFile(join(runDir, "agreements.jsonl"), raw)
  const agreements = parseAgreementRecordsJsonl(raw, {
    payload,
    onRefused: () => {
      throw Error("unexpected refusal")
    },
  })
  const applyRecovery = await planFactsMutation(repo, { batchId, records: [], agreements }, undefined)
  for (const path of applyRecovery.paths)
    expect(await repo.pathState.writeIndexIfIdentity(path.path, path.pre.index, path.post.index)).toBe(true)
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
  const { ops } = await readLedger(repo)
  expect(ops).toContainEqual(expect.objectContaining({ op: "source", t: Date.parse(sent_at), speaker: "person" }))
  expect(await repo.status()).toBe("")
})
