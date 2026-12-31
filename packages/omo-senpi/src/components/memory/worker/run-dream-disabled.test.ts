import { afterEach, expect, spyOn, test } from "bun:test"
import { existsSync } from "node:fs"
import { readFile, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { memorySettings } from "../memory.test-support"
import { pending } from "./run-dream-disabled.test-support"
import { updateRunLedger } from "./run-artifacts"
import { branchExists, cleanupFinalizationFixtures } from "./run-finalization.test-support"
import { createRunnerHarness } from "./runner.test-support"
import { rmEfaultTolerant } from "../teardown.test-support"

afterEach(cleanupFinalizationFixtures)

for (const origin of ["idle", "shutdown", "pressure"] as const) {
  test(`#given a pending ${origin} dream #when recovery finds dreams off for this agent #then it releases the slot and leaves the person's files and index alone`, async () => {
    const { repo, worktree, runtime, store, logs, final, ledger, disable, journal } = await pending(origin)
    const note = join(repo.dir, "system/base.md")
    const index = join(repo.dir, ".git/index")
    if (origin === "pressure") {
      await writeFile(note, "staged\n")
      expect(Bun.spawnSync(["git", "add", "system/base.md"], { cwd: repo.dir }).exitCode).toBe(0)
      await writeFile(note, "still typing\n")
    }
    const before = await readFile(note)
    const staged = await readFile(index)

    disable()
    await runtime.reconcile(undefined, origin === "shutdown" ? { waitPolicy: "none" } : {})
    await runtime.reconcile()

    expect(await final()).toMatchObject({ outcome: "no_changes", reason: "stale_dream" })
    expect(await repo.head()).toBe(worktree.baseSha)
    expect(await readFile(index)).toEqual(staged)
    expect(await readFile(note)).toEqual(before)
    expect(existsSync(join(repo.dir, "system/learned.md"))).toBe(false)
    expect(existsSync(worktree.dir)).toBe(false)
    expect(await branchExists(repo.dir, worktree.branch)).toBe(false)
    expect((await store.readState()).active).toBeUndefined()
    expect(await journal.captureReflectionSnapshot()).not.toBeNull()
    expect(logs.filter((entry) => (entry.details as { runId?: string })?.runId === ledger.runId)).toHaveLength(1)
  })
}

test("#given a dream started by hand #when automatic dreams are off #then recovery publishes its work", async () => {
  const { repo, runtime, final, disable } = await pending("manual")
  disable()
  await runtime.reconcile()
  expect(await final()).toMatchObject({ outcome: "merged" })
  expect(existsSync(join(repo.dir, "system/learned.md"))).toBe(true)
})

test("#given HEAD already contains the dream #when automatic dreams are off #then recovery finishes that commit even with later edits", async () => {
  const { repo, runtime, final, store, disable } = await pending("idle", true)
  disable()
  const head = await repo.head()
  await writeFile(join(repo.dir, "system/base.md"), "later edit\n")
  await runtime.reconcile()
  expect(await final()).toMatchObject({ outcome: "merged", integrationSha: head })
  expect(await repo.head()).toBe(head)
  expect(await readFile(join(repo.dir, "system/base.md"), "utf8")).toBe("later edit\n")
  expect((await store.readState()).active).toBeUndefined()
})

test.each([false, true])(
  "#given a supervised dream with a waiting reflection %s #when the setting changes after launch #then the dream releases its slot",
  async (waiting) => {
    let disabled: string | undefined
    const memory = memorySettings()
    memory.dream = {
      ...memory.dream,
      get enabled() {
        return !disabled || !existsSync(disabled)
      },
    }
    const item = await createRunnerHarness({
      childMode: "commit",
      dream: true,
      config: { memory, categories: { quick: { model: "omo-mock/mock-1" } } },
      sandbox: async (input) => {
        disabled = join(item.root, "off")
        const child = join(item.root, "switch-off.ts")
        await writeFile(
          child,
          `await import(${JSON.stringify(pathToFileURL(input.args[0]).href)})\nawait Bun.write(${JSON.stringify(disabled)}, "off")`,
        )
        return { ...input, args: [child, "commit"] }
      },
    })
    try {
      const dir = item.identity.paths.repo
      const head = () => Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: dir }).stdout.toString()
      const before = head()
      const queued = waiting
        ? await item.store.tryReserve({ ...item.run.request, trigger: "step-count", origin: undefined })
        : undefined
      if (queued && queued.status !== "pending") throw new Error("Expected a waiting reflection")
      const result = await item.runner.launch(item.run)
      expect(memory.dream.enabled).toBe(false)
      expect(result).toMatchObject({ outcome: "no_changes", reason: "stale_dream" })
      expect(head()).toBe(before)
      expect(result.launch?.runId).toBe(queued?.run.runId)
      expect((await item.store.readState()).active?.runId).toBe(queued?.run.runId)
      expect(await item.journal.captureReflectionSnapshot()).not.toBeNull()
    } finally {
      await rmEfaultTolerant(item.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    }
  },
)

test("#given a proposal that would fail validation #when the dream is already disabled #then it is dropped before validation", async () => {
  const item = await pending("shutdown")
  await updateRunLedger(join(item.runDir, "ledger.json"), { commonConfigSnapshot: "old configuration" })
  item.disable()
  await item.runtime.reconcile()
  expect((await item.final()).reason).toBe("stale_dream")
})

test("#given validation found no change #when dreams are disabled #then the original base is not mistaken for a published dream", async () => {
  const item = await pending("idle")
  await updateRunLedger(join(item.runDir, "ledger.json"), {
    validatedTipSha: item.worktree.baseSha,
    validatedChangedPaths: [],
  })
  item.disable()
  await item.runtime.reconcile()
  expect((await item.final()).reason).toBe("stale_dream")
})

test("#given a missing worktree #when a disabled dream has a validated tip #then it is dropped without counting a failure", async () => {
  const item = await pending("idle")
  await item.repo.worktreeRemove(item.worktree.dir, true)
  item.disable()
  await item.runtime.reconcile()
  expect(await item.final()).toMatchObject({ outcome: "no_changes", reason: "stale_dream" })
})

test("#given a receipt from before validation checkpoints #when a disabled dream has already landed #then recovery finishes it", async () => {
  const item = await pending("shutdown", true)
  item.disable()
  await item.runtime.reconcile()
  expect(await item.final()).toMatchObject({ outcome: "merged", integrationSha: await item.repo.head() })
})

for (const [origin, when] of [
  ["idle", "recovery"],
  ["manual", "recovery"],
  ["idle", "promotion"],
  ["idle", "waiting"],
] as const) {
  test(`#given a queued ${origin} dream #when dreams are off during ${when} #then ${origin === "idle" ? "the queue is cleared without launching" : "the manual request launches"}`, async () => {
    const { runtime, ledger, disable, journal, runDir, logs } = await pending("manual")
    const snapshot = await journal.captureReflectionSnapshot()
    if (!snapshot) throw new Error("Expected unreflected messages")
    const queued = await runtime.store.tryReserve({
      trigger: "dream",
      origin,
      conversationIds: ["conversation-a"],
      snapshots: [{ conversationId: "conversation-a", snapshot }],
    })
    if (queued.status !== "pending") throw new Error("Expected a pending dream")
    if (when === "recovery") await runtime.store.complete(ledger.runId, "failed", { deferPending: true })
    if (when === "waiting") {
      await unlink(join(runDir, "outcome.json"))
      await updateRunLedger(join(runDir, "ledger.json"), { launching: true, hardDeadlineAt: Date.now() + 60_000 })
    }
    const launch = spyOn(runtime.runner, "launch").mockRejectedValue(new Error("Stop at dispatch"))
    try {
      disable()
      if (when === "promotion") {
        const { launch: promoted } = await runtime.store.complete(ledger.runId, "failed")
        if (!promoted) throw new Error("Expected the waiting dream to be promoted")
        await runtime.launch(promoted)
      } else await runtime.reconcile(undefined, { waitPolicy: "none" })
      await runtime.settled()

      const state = await runtime.store.readState()
      expect(state.pending).toBeUndefined()
      if (origin === "idle") {
        expect(launch).not.toHaveBeenCalled()
        expect(logs.filter((entry) => (entry.details as { runId?: string })?.runId === queued.run.runId)).toHaveLength(
          1,
        )
        expect(state.active?.runId).toBe(when === "waiting" ? ledger.runId : undefined)
      } else {
        expect(launch).toHaveBeenCalledTimes(1)
        expect(launch.mock.calls[0]?.[0].runId).toBe(queued.run.runId)
      }
    } finally {
      launch.mockRestore()
    }
  })
}

test("#given a reflection queued before dream dispatch #when dreams turn off #then dispatch starts the reflection instead", async () => {
  const item = await pending("idle")
  const active = (await item.store.readState()).active
  if (!active) throw new Error("Expected an active dream")
  const queued = await item.runtime.store.tryReserve({ ...active.request, trigger: "step-count", origin: undefined })
  if (queued.status !== "pending") throw new Error("Expected a pending reflection")
  const launch = spyOn(item.runtime.runner, "launch").mockRejectedValue(new Error("Stop at dispatch"))
  try {
    item.disable()
    await item.runtime.launch(active)
    await item.runtime.settled()
    expect(launch.mock.calls.map(([run]) => run.runId)).toEqual([queued.run.runId])
    expect((await item.store.readState()).active?.runId).toBe(queued.run.runId)
  } finally {
    launch.mockRestore()
  }
})
