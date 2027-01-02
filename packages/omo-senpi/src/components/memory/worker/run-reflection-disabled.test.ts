import { afterEach, expect, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { TranscriptJournal } from "@oh-my-opencode/memory-core"
import { pending } from "./run-dream-disabled.test-support"
import { branchExists, cleanupFinalizationFixtures } from "./run-finalization.test-support"

afterEach(cleanupFinalizationFixtures)

async function queue(item: Awaited<ReturnType<typeof pending>>, trigger: "step-count" | "compaction" | "manual") {
  // A conversation of its own: the run before this one must not be the reason that it isn't launched.
  const journal = new TranscriptJournal({ journalDir: join(item.identity.paths.transcripts, "conversation-b") })
  await journal.reconcile([{ kind: "assistant", messageId: "assistant-b", textBlocks: ["remember this, too"] }])
  if (trigger === "compaction") await journal.setPendingCompaction(true)
  const snapshot = await journal.captureReflectionSnapshot()
  if (!snapshot) throw new Error("No snapshot")
  const queued = await item.runtime.store.tryReserve({
    trigger,
    conversationIds: ["conversation-b"],
    snapshots: [{ conversationId: "conversation-b", snapshot }],
  })
  if (queued.status !== "pending") throw new Error("Expected a waiting run")
  return { journal, run: queued.run }
}

for (const trigger of ["step-count", "compaction", "manual"] as const) {
  const byHand = trigger === "manual"
  test(`#given a waiting ${trigger} reflection #when reflection is switched off #then it ${byHand ? "still runs" : "is not launched and its conversation stays unread"}`, async () => {
    const item = await pending("reflection")
    const { journal, run: queued } = await queue(item, trigger)
    const launch = spyOn(item.runtime.runner, "launch").mockRejectedValue(new Error("Stop at dispatch"))
    try {
      item.disable()
      await item.runtime.reconcile()
      await item.runtime.settled()
      expect(launch.mock.calls.map(([run]) => run.runId)).toEqual(byHand ? [queued.runId] : [])
      expect((await item.store.readState()).pending).toBeUndefined()
      expect(await journal.captureReflectionSnapshot()).not.toBeNull()
    } finally {
      launch.mockRestore()
    }
  })
}

test("#given a reserved reflection #when reflection is switched off before it starts #then the launch is refused", async () => {
  const item = await pending("reflection")
  const launch = spyOn(item.runtime.runner, "launch").mockRejectedValue(new Error("Stop at dispatch"))
  try {
    item.disable()
    const { active } = await item.store.readState()
    if (!active) throw new Error("Expected an active reservation")
    await item.runtime.launch(active)
    expect(launch).not.toHaveBeenCalled()
    expect((await item.store.readState()).active).toBeUndefined()
    expect(await item.journal.captureReflectionSnapshot()).not.toBeNull()
  } finally {
    launch.mockRestore()
  }
})

test("#given a finished reflection nobody has saved #when reflection is switched off #then no note changes, the slot is free and the conversation stays unread", async () => {
  const { repo, worktree, runtime, store, journal, final, ledger, logs, disable } = await pending("reflection")
  disable()
  await runtime.reconcile()
  expect(await final()).toMatchObject({ outcome: "no_changes", reason: "reflection_off" })
  expect(await repo.head()).toBe(worktree.baseSha)
  expect(existsSync(join(repo.dir, "system/learned.md"))).toBe(false)
  expect(await branchExists(repo.dir, worktree.branch)).toBe(false)
  expect((await store.readState()).active).toBeUndefined()
  expect(await journal.captureReflectionSnapshot()).not.toBeNull()
  expect(logs.filter((entry) => (entry.details as { runId?: string })?.runId === ledger.runId)).toHaveLength(1)
})

test("#given a reflection already in the notes #when reflection is switched off before it is settled #then it counts as saved", async () => {
  const { repo, runtime, final, disable } = await pending("reflection", true)
  disable()
  const head = await repo.head()
  await runtime.reconcile()
  expect(await final()).toMatchObject({ outcome: "merged", integrationSha: head })
})

test("#given only dreams are switched off #when a finished reflection is settled #then it is saved as before", async () => {
  const { repo, runtime, final, file } = await pending("reflection")
  file(JSON.stringify({ memory: { dream: { enabled: false } } }))
  await runtime.reconcile()
  expect(await final()).toMatchObject({ outcome: "merged" })
  expect(existsSync(join(repo.dir, "system/learned.md"))).toBe(true)
})
