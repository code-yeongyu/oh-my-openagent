import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import {
  buildDefaultSeedFiles,
  GitMemoryRepo,
  parseFactsExtractionJsonl,
  planFactsMutation,
  proposalId,
  renderClaimReceipt,
} from "@oh-my-opencode/memory-core"

import { FactsExtractorRunner, fixture, runnerOptions } from "./facts-runner.test-support"
import { writeRunJsonAtomic } from "./worker/run-artifacts"

test.each(["extracted", "staged", "written", "foreign edit"])(
  "reconcile rechecks each %s user receipt against its own proposal",
  async (stage) => {
    // given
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
    const legacy = [
      { kind: "assistant", source_message_id: "C", text: "C" },
      { kind: "user", source_message_id: "C-reply", text: "ok" },
    ]
    await writeRunJsonAtomic(join(runDir, "facts-payload.json"), {
      entries: [{ ...queued, entries: [...entries, ...legacy] }],
    })
    const facts = ["A", "B", "C"].map((id) => ({
      scope: "project",
      text: "Decision " + id,
      date: "2026-08-10",
      receipt: { source: "user", userQuote: "ok", approves: proposalId(id) },
    }))
    const extraction = facts.map((fact) => JSON.stringify(fact)).join("\n")
    await writeFile(join(runDir, "extraction.jsonl"), extraction)
    const applyRecovery =
      stage !== "extracted"
        ? await planFactsMutation(repo, { batchId, records: parseFactsExtractionJsonl(extraction) }, undefined)
        : undefined
    for (const path of applyRecovery?.paths ?? []) {
      expect(await repo.pathState.writeIndexIfIdentity(path.path, path.pre.index, path.post.index)).toBe(true)
      if (stage === "written") await repo.pathState.writeWorktree(path.path, path.post.worktree)
      if (stage === "foreign edit") {
        await mkdir(join(repo.dir, "notes/facts"), { recursive: true })
        await writeFile(join(repo.dir, path.path), "foreign")
      }
    }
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
    const note = await readFile(join(repo.dir, "notes/facts/2026-08.md"), "utf8")
    if (stage === "foreign edit") {
      expect(note).toBe("foreign")
      expect(await queue.listPending()).toHaveLength(1)
      expect((await repo.log()).some((commit) => commit.trailers["Omo-Facts-Batch"] === batchId)).toBe(false)
      return
    }
    expect(await queue.listPending()).toHaveLength(0)
    const lowered = renderClaimReceipt({ source: "agent", downgraded: true })
    expect(note).toContain("Decision A (source: " + lowered + ")")
    expect(note).toContain("Decision C (source: " + lowered + ")")
    expect(note).toContain(
      "Decision B (source: " + renderClaimReceipt({ source: "user", userQuote: "ok", approves: proposalId("B") }) + ")",
    )
    expect(await repo.status()).toBe("")
  },
  30_000,
)
