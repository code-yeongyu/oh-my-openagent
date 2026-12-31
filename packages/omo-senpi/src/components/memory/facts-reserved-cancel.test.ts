import { expect, test } from "bun:test"
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { FactsFailureStore } from "@oh-my-opencode/memory-core"
import { FactsExtractorRunner, fixture, onlyRunDir, runnerOptions, runLedgers } from "./facts-runner.test-support"

test("#given a pending batch #when cancelled during reservation #then the run ends without penalizing the batch", async () => {
  const { root, identity, queue } = await fixture()
  const controller = new AbortController()
  let clock = Date.parse("2026-08-10T12:00:00Z")
  const runner = new FactsExtractorRunner(
    runnerOptions(root, identity, queue, "fact", {
      now: () => new Date(clock),
      createBatchId() {
        // Let the synchronous pre-reservation check pass, then abort at the first await.
        queueMicrotask(() => controller.abort())
        return randomUUID()
      },
    }),
  )

  expect(await runner.launchPending(controller.signal)).toEqual({ status: "skipped" })
  const [ledger] = await runLedgers(identity)
  if (!ledger) throw new Error("Expected a reserved run")
  expect(ledger.pid).toBeUndefined()
  const claimId = randomUUID()
  const claimed = await queue.claim(await queue.listPending(), claimId)
  await queue.releaseClaim(claimed, claimId)
  expect(claimed).toHaveLength(1)
  expect(await runner.reconcilePending()).toEqual({ status: "empty" })
  const dir = await onlyRunDir(identity)
  expect(JSON.parse(await readFile(join(dir, "abandoned.json"), "utf8"))).toMatchObject({
    runId: ledger.runId,
    reason: "session_shutdown",
  })

  clock = ledger.deadlineAt + 1
  expect(await runner.reconcilePending()).toEqual({ status: "empty" })
  expect((await new FactsFailureStore({ identityPaths: identity.paths }).readFailures()).entries).toEqual([])
  expect(await queue.listPending()).toHaveLength(1)
}, 60_000)
