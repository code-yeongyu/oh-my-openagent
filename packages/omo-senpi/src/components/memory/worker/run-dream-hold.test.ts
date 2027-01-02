import { afterEach, expect, spyOn, test } from "bun:test"
import { existsSync, statSync } from "node:fs"
import { rm, utimes } from "node:fs/promises"
import { join } from "node:path"
import * as commands from "../commands/runtime-loader"
import { readReflectionHealth } from "./health"
import { emitReflectionHealthAlert } from "./health-alert"
import { pending } from "./run-dream-disabled.test-support"
import { cleanupFinalizationFixtures } from "./run-finalization.test-support"
import { reconcileReflectionRuns } from "./run-reconciliation"

afterEach(cleanupFinalizationFixtures)

type Fixture = Awaited<ReturnType<typeof pending>>

async function queue(item: Fixture, kind: "step-count" | "manual" | "idle") {
  const snapshot = await item.journal.captureReflectionSnapshot()
  if (!snapshot) throw new Error("No snapshot")
  const request = kind === "step-count" ? { trigger: kind } : { trigger: "dream" as const, origin: kind }
  const queued = await item.runtime.store.tryReserve({
    ...request,
    conversationIds: ["conversation-a"],
    snapshots: [{ conversationId: "conversation-a", snapshot }],
  })
  if (queued.status !== "pending") throw new Error("Expected a waiting run")
  return queued.run
}

for (const kind of ["step-count", "manual", "idle"] as const) {
  test(`#given a waiting ${kind} request #when the active dream is dropped #then the same pass ${kind === "idle" ? "drops it" : "dispatches it"}`, async () => {
    const item = await pending("idle")
    const queued = await queue(item, kind)
    const launch = spyOn(item.runtime.runner, "launch").mockRejectedValue(new Error("Stop at dispatch"))
    try {
      item.disable()
      await item.runtime.reconcile()
      await item.runtime.settled()
      expect((await item.final()).reason).toBe("stale_dream")
      const state = await item.store.readState()
      expect(state.pending).toBeUndefined()
      expect(launch.mock.calls.map(([run]) => run.runId)).toEqual(kind === "idle" ? [] : [queued.runId])
      expect(state.active?.runId).toBe(kind === "idle" ? undefined : queued.runId)
      expect(await item.journal.captureReflectionSnapshot()).not.toBeNull()
      expect(existsSync(join(item.identity.paths.runtime, "dream", "state.json"))).toBe(false)
    } finally {
      launch.mockRestore()
    }
  })
}

test("#given three failures #when a dream is dropped #then the streak and its alert survive", async () => {
  const item = await pending("idle")
  const dir = join(item.identity.paths.reflection, "completions")
  for (const runId of ["a", "b", "c"])
    await Bun.write(
      join(dir, runId + ".json"),
      JSON.stringify({
        runId,
        outcome: "failed",
        reason: "child_exit",
        finishedAt: new Date(Date.now() - 5000).toISOString(),
      }),
    )
  item.disable()
  await item.runtime.reconcile()
  expect(await readReflectionHealth(dir)).toMatchObject({ streak: 3 })
  expect((await Bun.file(join(dir, item.ledger.runId + ".json")).json()).consecutiveFailures).toBe(3)
  expect(await emitReflectionHealthAlert(dir, item.identity.id, item.live, () => true)).toBe(true)
})

async function held(item: Fixture) {
  expect(await item.repo.head()).toBe(item.worktree.baseSha)
  expect(existsSync(item.worktree.dir)).toBe(true)
  expect(existsSync(join(item.runDir, "final.json"))).toBe(false)
  expect((await item.store.readState()).active?.runId).toBe(item.ledger.runId)
}

for (const [problem, text] of [
  ["truncated", "{"],
  ["unavailable", new Error("Loader unavailable")],
  ["unreadable", null],
  ["invalid", '{"memory":{"dream":{"enabled":"false"}}}'],
  ["misspelled for this agent", '{"memory":{"agents":{"agent-test":{"dream":{"enabld":false}}}}}'],
  ["misspelled", '{"memory":{"dream":{"enabeld":false}}}'],
] as const) {
  test(`#given config that is ${problem} #when a dream finishes #then it waits with one warning and resumes on a valid default`, async () => {
    const item = await pending(problem === "truncated" ? "shutdown" : "idle")
    item.file(text)
    await item.runtime.reconcile()
    await item.runtime.reconcile()
    await held(item)
    expect(item.warnings).toEqual(["warning"])
    item.file(problem === "truncated" ? undefined : "{}")
    await item.runtime.reconcile()
    expect((await item.final()).outcome).toBe("merged")
  })
}

for (const stage of ["pending", "promoted"] as const) {
  test(`#given a ${stage} idle dream #when the config breaks #then it stays queued until repaired`, async () => {
    const item = await pending("manual")
    const queued = await queue(item, "idle")
    const launch = spyOn(item.runtime.runner, "launch").mockRejectedValue(new Error("Stop at dispatch"))
    try {
      item.file("{")
      const result = await item.store.complete(
        item.ledger.runId,
        "failed",
        stage === "pending" ? { deferPending: true } : undefined,
      )
      if (result.launch) await item.runtime.launch(result.launch)
      else {
        const path = join(item.identity.paths.reflection, "pending.json")
        const stamp = new Date(Date.now() - 60_000)
        await utimes(path, stamp, stamp)
        const original = statSync(path).mtimeMs
        await item.runtime.reconcile()
        expect(statSync(path).mtimeMs).toBe(original)
        expect((await item.final()).outcome).toBe("merged")
      }
      await item.runtime.settled()
      expect(launch).not.toHaveBeenCalled()
      expect((await item.store.readState()).pending?.runId).toBe(queued.runId)
      expect(item.warnings).toEqual(["warning"])
      item.file("{}")
      await item.runtime.reconcile()
      await item.runtime.settled()
      expect(launch.mock.calls.map(([run]) => run.runId)).toEqual([queued.runId])
    } finally {
      launch.mockRestore()
    }
  })
}

for (const waiting of [false, true]) {
  test(`#given a missing runtime ${waiting ? "with a queue" : "at finalization"} #when recovery repeats #then it warns once per session and resumes when repaired`, async () => {
    const item = await pending("idle")
    if (waiting) {
      await queue(item, "idle")
      await item.store.complete(item.ledger.runId, "failed", { deferPending: true })
      await rm(item.runDir, { recursive: true })
    }
    item.disable()
    const missing = spyOn(commands, "loadMemoryCommandsRuntime").mockRejectedValue(new Error("Missing runtime"))
    try {
      await item.runtime.reconcile()
      await item.runtime.reconcile()
      if (waiting) expect((await item.store.readState()).pending).toBeDefined()
      else await held(item)
      expect(item.warnings).toEqual(["warning"])
      item.live.sessionId = "second"
      await item.runtime.reconcile()
      expect(item.warnings).toEqual(["warning", "warning"])
    } finally {
      missing.mockRestore()
    }
    await item.runtime.reconcile()
    if (waiting) expect(await item.store.readState()).toEqual({})
    else expect((await item.final()).reason).toBe("stale_dream")
  })
}

for (const change of ["disabled", "broken", "landed"] as const) {
  test(`#given a valid dream #when it becomes ${change} while waiting for the writer lock #then recovery ${change === "broken" ? "holds it" : change === "landed" ? "recognizes HEAD" : "drops it"}`, async () => {
    const item = await pending("idle")
    await reconcileReflectionRuns({
      identity: item.identity,
      reservation: item.store,
      automaticDream: item.runtime.runner.automaticDream,
      withWriterLock: async (operation) => {
        if (change === "landed")
          expect(
            Bun.spawnSync(["git", "merge", "--ff-only", item.validation.tipSha], { cwd: item.repo.dir }).exitCode,
          ).toBe(0)
        if (change === "broken") item.file("{")
        else item.disable()
        return operation()
      },
    })
    if (change === "broken") {
      await held(item)
      expect(item.warnings).toEqual(["warning"])
    } else if (change === "landed")
      expect(await item.final()).toMatchObject({ outcome: "merged", integrationSha: item.validation.tipSha })
    else {
      expect((await item.final()).reason).toBe("stale_dream")
      expect(await item.repo.head()).toBe(item.worktree.baseSha)
    }
  })
}

test("#given a damaged setting just before HEAD moves #when repaired #then the held save can finish once", async () => {
  const item = await pending("idle")
  const { repo, runtime, ledger } = item
  const lock = join(repo.dir, ".git/index.lock")
  const read = runtime.runner.automaticDream.disabled
  const setting = spyOn(runtime.runner.automaticDream, "disabled").mockImplementation((request) => {
    if (existsSync(lock)) item.file("{")
    return read(request)
  })
  try {
    await runtime.reconcile()
    await held(item)
    expect(existsSync(lock)).toBe(false)
    expect(existsSync(join(repo.dir, ".git/omo-reflection-publication"))).toBe(false)
    expect(item.warnings).toEqual(["warning"])
  } finally {
    setting.mockRestore()
  }
  item.file("{}")
  await runtime.reconcile()
  expect((await item.final()).outcome).toBe("merged")
  expect(await repo.head()).not.toBe(ledger.baseSha)
})
