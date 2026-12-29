import { describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, readFile, readdir, rm } from "node:fs/promises"
import { join } from "node:path"

import { FactsFailureStore } from "@oh-my-opencode/memory-core"
import { enqueue, fixture, runnerOptions, FactsExtractorRunner } from "./facts-runner.test-support"

describe("facts runner shutdown abort boundary", () => {
  test("#given an aborted drain signal #when launch is attempted #then no run is reserved, no child spawns, and the batch stays retryable", async () => {
    // given
    const { root, identity, queue } = await fixture()
    const runner = new FactsExtractorRunner(runnerOptions(root, identity, queue, "fact", {}))
    const aborted = new AbortController()
    aborted.abort()

    // when
    const result = await runner.launchPending(aborted.signal)

    // then
    expect(result.status).toBe("skipped")
    expect(await queue.listPending()).toHaveLength(1)
    expect(existsSync(join(identity.paths.facts, "runs"))).toBe(false)
  }, 30_000)

  test("#given an in-flight facts child #when cancelActive is requested #then it is abandoned without consuming the queue or recording a failure", async () => {
    // given
    const { root, identity, queue } = await fixture()
    let signalStart: (() => void) | undefined
    const startCalled = new Promise<void>((resolve) => {
      signalStart = resolve
    })
    let aborted = 0
    let disposed = 0
    const runner = new FactsExtractorRunner(
      runnerOptions(root, identity, queue, "fact", {
        createRunner: () => ({
          start: async () => {
            signalStart?.()
            return {
              task_id: "facts-child",
              sessionId: "facts-child",
              effectiveModel: () => undefined,
              steer: async () => undefined,
              followUp: async () => undefined,
              abort: async () => {
                aborted += 1
              },
              subscribe: () => () => undefined,
              waitForIdle: async () => await new Promise(() => undefined),
              lastAssistantText: () => undefined,
              dispose: () => {
                disposed += 1
              },
            }
          },
        }),
      }),
    )
    const launch = runner.launchPending()
    await startCalled

    // when
    await runner.cancelActive()
    const result = await launch
    const runs = await readdir(join(identity.paths.facts, "runs"))
    const runDir = join(identity.paths.facts, "runs", runs[0] ?? "missing")

    // then
    expect(result.status).toBe("failed")
    expect(aborted).toBe(1)
    expect(disposed).toBe(1)
    expect(existsSync(join(runDir, "abandoned.json"))).toBe(true)
    expect(existsSync(join(runDir, "outcome.json"))).toBe(false)
    expect(existsSync(join(runDir, "final.json"))).toBe(false)
    expect(await queue.listPending()).toHaveLength(1)
    expect((await new FactsFailureStore({ identityPaths: identity.paths }).readFailures()).entries).toHaveLength(0)
    expect(await readFile(join(runDir, "abandoned.json"), "utf8")).toContain("session_shutdown")

    const next = new FactsExtractorRunner(runnerOptions(root, identity, queue, "fact"))
    expect((await next.launchPending()).status).toBe("committed")
    expect(await queue.listPending()).toHaveLength(0)
  }, 30_000)

  test.each([
    { cancelBetweenBatches: true, expectedRuns: 1, expectedPending: 1 },
    { cancelBetweenBatches: false, expectedRuns: 2, expectedPending: 0 },
  ])(
    "#given two successive batches #when cancelBetweenBatches=$cancelBetweenBatches #then exactly $expectedRuns batches finish and $expectedPending remain queued (#13319)",
    async ({ cancelBetweenBatches, expectedRuns, expectedPending }) => {
      // given: queue the second batch only after the first child has settled.
      const { root, identity, queue } = await fixture()
      const runner = new FactsExtractorRunner(runnerOptions(root, identity, queue, "fact"))
      const consume = queue.markConsumed.bind(queue)
      let queuedSecondBatch = false
      let cancel: Promise<void> | undefined
      queue.markConsumed = async (entries) => {
        await consume(entries)
        if (queuedSecondBatch) return
        queuedSecondBatch = true
        await enqueue(queue, identity, "session-2", "m2", "The runner drains after success.")
        // The first run's terminal write is the boundary between drain attempts.
        if (cancelBetweenBatches) cancel = runner.cancelActive()
      }

      // when
      const result = await runner.launchPending()
      await cancel
      const runs = await readdir(join(identity.paths.facts, "runs"))

      // then: cancellation preserves batch two; an uninterrupted drain commits both.
      expect(result.status).toBe("committed")
      expect(queuedSecondBatch).toBe(true)
      expect(runs).toHaveLength(expectedRuns)
      for (const run of runs) {
        expect(existsSync(join(identity.paths.facts, "runs", run, "final.json"))).toBe(true)
      }
      expect(await queue.listPending()).toHaveLength(expectedPending)
    },
  )

  test("#given a test teardown while a drain's child is still running #when the fixture cleans up #then the drain has settled before the root is removed (#13319)", async () => {
    // given: the shape a timed-out test leaves behind - a launch nobody awaits, its child never idle.
    const { root, identity, queue, cleanup } = await fixture(undefined, { registerCleanup: false })
    let signalStart: (() => void) | undefined
    const startCalled = new Promise<void>((resolve) => {
      signalStart = resolve
    })
    const runner = new FactsExtractorRunner(
      runnerOptions(root, identity, queue, "fact", {
        createRunner: () => ({
          start: async (spec) => {
            signalStart?.()
            return {
              task_id: spec.taskId,
              sessionId: spec.taskId,
              effectiveModel: () => undefined,
              steer: async () => undefined,
              followUp: async () => undefined,
              abort: async () => undefined,
              subscribe: () => () => undefined,
              waitForIdle: async () => await new Promise(() => undefined),
              lastAssistantText: () => undefined,
              dispose: () => undefined,
            }
          },
        }),
      }),
    )
    let settled = false
    const launch = runner.launchPending().finally(() => {
      settled = true
    })
    await startCalled

    // when
    await cleanup()

    // then
    expect(settled).toBe(true)
    expect((await launch).status).toBe("failed")
    expect(existsSync(root)).toBe(false)
  })

  test("#given the abort fires at the batch-id hook mid-composite #when launch proceeds #then the reservation boundary refuses to start", async () => {
    // given: the abort lands mid-composite, inside the batch-id hook right before the
    // reservation boundary - the composite must stop before creating the run.
    const { root, identity, queue } = await fixture()
    const aborted = new AbortController()
    const runner = new FactsExtractorRunner(
      runnerOptions(root, identity, queue, "fact", {
        createBatchId: () => {
          aborted.abort()
          return "11111111-1111-4111-8111-111111111111"
        },
      }),
    )

    // when
    const result = await runner.launchPending(aborted.signal)

    // then
    expect(result.status).toBe("skipped")
    expect(await queue.listPending()).toHaveLength(1)
    expect(existsSync(join(identity.paths.facts, "runs"))).toBe(false)
  }, 30_000)

  test("#given a bind-time reconcile still in flight #when cancelActive is requested #then it settles only after the reconcile stops, and the reconcile launches nothing", async () => {
    // Maintenance floats past bind. Shutdown must join its real artifact cleanup before
    // releasing the identity, even though reconcile no longer reads launch/failure eligibility.
    const { root, identity, queue } = await fixture()
    const tombstone = join(identity.paths.facts, "runs", ".prune-interrupted")
    await mkdir(tombstone, { recursive: true })
    const cleanupStarted = Promise.withResolvers<void>()
    const cleanupGate = Promise.withResolvers<void>()
    const runner = new FactsExtractorRunner(
      runnerOptions(root, identity, queue, "fact", {
        resolveModelRegistry: () => {
          throw new Error("maintenance must not resolve a launch model")
        },
        removeRunArtifact: async (path) => {
          if (path === tombstone) {
            cleanupStarted.resolve()
            await cleanupGate.promise
          }
          await rm(path, { recursive: true, force: true })
        },
      }),
    )
    const order: string[] = []
    const reconcile = runner.reconcilePending().then((result) => {
      order.push("reconcile")
      return result
    })
    await cleanupStarted.promise

    // when
    const cancel = runner.cancelActive().then(() => {
      order.push("cancel")
    })
    cleanupGate.resolve()
    await Promise.all([cancel, reconcile])

    // then
    expect(order).toEqual(["reconcile", "cancel"])
    expect((await reconcile).status).toBe("skipped")
    expect(await queue.listPending()).toHaveLength(1)
    expect(await readdir(join(identity.paths.facts, "runs"))).toEqual([])
    expect(existsSync(tombstone)).toBe(false)
    expect(existsSync(join(identity.paths.repo, ".git"))).toBe(false)
  }, 30_000)
})
