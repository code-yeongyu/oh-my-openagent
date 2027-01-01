import { attendWishes, leaveWishes } from "./wish-notice"
import { expect, test } from "bun:test"
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  buildDefaultSeedFiles,
  GitMemoryRepo,
  TranscriptJournal,
  parseAgreementRecordsJsonl,
  parseAgreementProposalsJsonl,
  factsRecordsHash,
  projectTranscriptEntries,
  type FactsPayload,
  parseFactsExtractionJsonl,
  readLedger,
  applyFactsBatch,
  type FactsApplyRecovery,
  type FactsBatch,
  proposalId,
  renderClaimReceipt,
} from "@oh-my-opencode/memory-core"

import { FactsExtractorRunner, fixture, runnerOptions } from "./facts-runner.test-support"
import { writeRunJsonAtomic } from "./worker/run-artifacts"

async function interruptAfterPlanning(repo: GitMemoryRepo, batch: FactsBatch) {
  const plans: FactsApplyRecovery[] = []
  await expect(
    applyFactsBatch(
      repo,
      batch,
      { agentId: "fixture", authorName: "Fixture" },
      {
        publishRecovery: async (plan) => {
          plans.push(plan)
          throw new Error("interrupted after ledger commit")
        },
      },
    ),
  ).rejects.toThrow("interrupted after ledger commit")
  const [plan] = plans
  if (!plan) throw Error("missing ordinary plan")
  for (const path of plan.paths)
    expect(await repo.pathState.writeIndexIfIdentity(path.path, path.pre.index, path.post.index)).toBe(true)
  return plan
}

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
        sent_at: "2026-08-10T00:00:00Z",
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
      ...(stage === "unplanned" && { agreementEventVersion: 2 }),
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
    // An interrupted extraction can have a proposal file but no confirmation map.
    const proposal = {
      ...rule,
      source: { sessionId: queued.sessionId, messageId: "B-reply" },
      about: "fixtures",
      quote: "ok",
    }
    await writeFile(join(runDir, "agreements.jsonl"), stage === "unplanned" ? JSON.stringify(proposal) : raw)
    const agreements = stage === "filtered" || stage === "withdrawn" ? [] : parseAgreementRecordsJsonl(raw)
    // A run of this version plans from the records after its own recheck, not from the extraction file.
    const records = parseFactsExtractionJsonl(extraction).map((record) =>
      stage === "withdrawn" || ((stage === "rechecked" || stage === "filtered") && record.text !== "Decision B")
        ? { ...record, receipt: { source: "agent" as const, downgraded: true as const } }
        : record,
    )
    const applyRecovery =
      stage === "unplanned" ? undefined : await interruptAfterPlanning(repo, { batchId, records, agreements })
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

test("an interrupted mixed batch retains the speaker and suffix through recovery", async () => {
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
  const text = 'Review files [about "docs!"] [except "draft"] [until 2099-01-01]'
  const raw = JSON.stringify({
    action: "new",
    date: payload.today,
    text,
    applies: "global",
    source: { sessionId: queued.sessionId, messageId: "m1" },
  })
  await writeRunJsonAtomic(join(runDir, "facts-payload.json"), payload)
  const fact = JSON.stringify({ scope: "project", text: "Build output", date: payload.today })
  await writeFile(join(runDir, "extraction.jsonl"), fact)
  await writeFile(join(runDir, "agreements.jsonl"), raw)
  const agreements = parseAgreementRecordsJsonl(raw, {
    payload,
    onRefused: () => {
      throw Error("unexpected refusal")
    },
  })
  const applyRecovery = await interruptAfterPlanning(repo, {
    batchId,
    records: parseFactsExtractionJsonl(fact),
    agreements,
  })
  const before = await readLedger(repo)
  expect(before.rows.map((row) => row.text)).toEqual([text])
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
  expect(ops).toEqual(before.ops)
  expect(ops.filter((op) => op.op === "source")).toHaveLength(1)
  expect(await queue.listPending()).toHaveLength(0)
  expect(await readFile(join(repo.dir, "notes/facts/2026-08.md"), "utf8")).toContain("Build output")
  expect(ops).toContainEqual(expect.objectContaining({ op: "source", t: Date.parse(sent_at), speaker: "person" }))
  expect(await repo.status()).toBe("")
})

const recoveryStages = ["planned", "receipt", "removed", "killed", "concurrent", "denied"]
test.each(recoveryStages)("a confirmed wish survives a %s run", async (stage) => {
  // given
  const { root, identity, queue } = await fixture()
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  await repo.init({ seedFiles: buildDefaultSeedFiles() })
  const [queued] = await queue.listPending()
  if (!queued) throw Error("missing queue entry")
  const runId = "wish-recovery"
  const batchId = "11111111-1111-4111-8111-111111111112"
  const runDir = join(identity.paths.facts, "runs", runId)
  await mkdir(runDir, { recursive: true })
  const sent_at = "2026-08-10T00:00:00.000Z"
  const quote = "From now on filter the message monitor."
  const entries = projectTranscriptEntries(
    { kind: "user", origin: "person", messageId: "m1", text: quote, sent_at },
    sent_at,
  )
  const id = "1234567890"
  const text = "Never filter the message monitor"
  const payload: FactsPayload = {
    version: 1,
    agreementEventVersion: 2,
    identity: identity.id,
    today: "2026-08-10",
    knownPeople: [],
    primaryHuman: { slug: "human", aliases: [] },
    entries: [{ ...queued, entries }],
    agreements: [{ id, text, scope: "global", by: "agent", status: "active", n: 0 }],
  }
  const raw = JSON.stringify({
    action: "change",
    id,
    quote,
    date: payload.today,
    source: { sessionId: queued.sessionId, messageId: "m1" },
  })
  const proposals = parseAgreementProposalsJsonl(raw, payload, () => {
    throw Error("invalid proposal")
  })
  const fact = JSON.stringify({ scope: "project", text: "Build output", date: payload.today })
  const batch = { batchId, records: parseFactsExtractionJsonl(fact), agreements: proposals }
  const applyRecovery = stage === "planned" ? await interruptAfterPlanning(repo, batch) : undefined
  if (stage === "receipt") await applyFactsBatch(repo, batch, { agentId: identity.id, authorName: "Fixture" })
  await writeRunJsonAtomic(join(runDir, "facts-payload.json"), payload)
  await writeFile(join(runDir, "extraction.jsonl"), fact)
  await writeFile(join(runDir, "agreements.jsonl"), raw)
  await writeRunJsonAtomic(join(runDir, "ledger.json"), {
    version: 1,
    runId,
    batchId,
    kind: "facts",
    applyRecovery,
    agreementChecks: { [factsRecordsHash([], proposals)]: { verdict: "wish", target: id } },
    queued: [{ conversationId: queued.conversationId, ...queued.range }],
  })
  await writeRunJsonAtomic(join(runDir, "outcome.json"), { runId, timedOut: false, childExit: { code: 0 } })
  // when
  await new FactsExtractorRunner(runnerOptions(root, identity, queue, "empty")).reconcilePending()
  const dir = identity.paths.notices
  if (stage === "killed" || stage === "concurrent") {
    if (stage === "concurrent") await attendWishes(dir, queued.sessionId, { show: () => false })
    const child = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `
      import { attendWishes, leaveWishes } from "./wish-notice"
      const [dir, session, stage] = process.argv.slice(1)
      await attendWishes(dir, session, {show() {
        if (stage === "killed") process.kill(process.pid, "SIGKILL")
        return false
      }})
      await leaveWishes(dir, session)
      await attendWishes(dir, "other", {show() { throw Error("claimed a live window's line") }})
    `,
        dir,
        queued.sessionId,
        stage,
      ],
      { cwd: import.meta.dir },
    )
    if (stage === "killed") expect(child.signalCode).toBe("SIGKILL")
    else expect(child.exitCode, child.stderr.toString()).toBe(0)
  }
  if (stage === "denied") {
    await attendWishes(dir, queued.sessionId, { show: () => false })
    const parent = join(dir, "wish-sessions")
    const [session] = await readdir(parent)
    if (!session) throw Error("Missing session folder")
    const folder = join(parent, session)
    const [name] = await readdir(folder)
    if (!name) throw Error("Missing window registration")
    const file = join(folder, name)
    await rename(file, file + ".saved")
    await mkdir(file)
    try {
      await expect(leaveWishes(dir, queued.sessionId)).rejects.toThrow()
    } finally {
      await rm(file, { recursive: true })
      await rename(file + ".saved", file)
    }
    await attendWishes(dir, "other", { sender: "partner", show: () => false })
    await leaveWishes(dir, "other")
    expect(await readdir(folder)).toEqual([])
  }
  const session = stage === "killed" || stage === "denied" ? "next" : queued.sessionId
  const lines: string[] = []
  for (let i = 0; i < 2; i++)
    await attendWishes(dir, session, {
      show(line) {
        lines.push(line)
        return true
      },
    })
  await leaveWishes(dir, session)
  // then
  expect(await queue.listPending()).toHaveLength(0)
  expect(lines).toEqual([expect.stringContaining(text)])
  expect(lines[0]?.startsWith(payload.today)).toBe(session === "next")
})
