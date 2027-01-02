import { afterEach, describe, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { deliverDreamBudgetMiss, readMemoryReceipts } from "@oh-my-opencode/memory-core"

import { estimateSystemTokens } from "../commands/tokens"
import { readReflectionCompletion } from "./completion-records"
import { readRunJson, writeRunJsonAtomic } from "./run-artifacts"
import type { ReservationRunLedger } from "./reservation-run-ledger"
import { reconcileReflectionRuns } from "./run-reconciliation"
import {
  cleanupReconciliationFixtures,
  commitOrphanWorktree,
  reconciliationFixture as fixture,
} from "./run-reconciliation.test-support"

afterEach(cleanupReconciliationFixtures)

const STARTED_AT = "2026-08-10T00:00:00.000Z"
const HARD_DEADLINE_AT = Date.parse("2026-08-10T00:10:00.000Z")
const CLEAN_EXIT = {
  version: 1,
  runId: "run-orphan",
  attempt: 1,
  code: 0,
  signal: null,
  finishedAt: "2026-08-10T00:05:00.000Z",
  timedOut: false,
}

type Item = Awaited<ReturnType<typeof fixture>>

async function deadSupervisorRun(childExit: unknown, refused?: "dream" | "reflection"): Promise<Item> {
  const item = await fixture(refused === "dream" ? "dream" : "step-count")
  if (refused === undefined) await commitOrphanWorktree(item)
  else {
    const text =
      refused === "dream" ? "---\ndescription: Base\n---\n" : "---\ndescription: One\ndescription: Two\n---\nbase\n"
    await writeFile(join(item.worktree.dir, "system/base.md"), text)
  }
  await writeRunJsonAtomic(join(item.runDir, "ledger.json"), {
    ...item.ledger,
    ...(refused === "dream" ? { origin: "pressure", systemTokenBudget: 2, systemTokenTarget: 1 } : {}),
    attempt: 1,
    startedAt: STARTED_AT,
    launching: false,
    hardDeadlineAt: HARD_DEADLINE_AT,
    deadlineAt: HARD_DEADLINE_AT + 100,
    pid: 222,
    processStart: "supervisor-start",
    childPid: 333,
    childProcessStart: "child-start",
  })
  if (childExit !== undefined) await writeFile(join(item.runDir, "child-exit.json"), JSON.stringify(childExit))
  return item
}

async function reconcile(item: Item) {
  return reconcileReflectionRuns({
    identity: item.identity,
    reservation: item.store,
    now: () => HARD_DEADLINE_AT + 60_000,
    getPidLiveness: () => "dead",
  })
}

async function events(item: Item): Promise<string[]> {
  const { receipts } = await readMemoryReceipts(item.identity.paths.runtime, {})
  return [...receipts]
    .reverse()
    .filter((receipt) => receipt.kind !== "facts" && receipt.runId === "run-orphan")
    .map((receipt) => receipt.event)
}

describe("tip recovery after a dead supervisor", () => {
  test("an exit after the original budget but before the admitted deadline is recovered", async () => {
    const item = await deadSupervisorRun({ ...CLEAN_EXIT, finishedAt: "2026-08-10T00:15:00.000Z" })
    const ledger = await readRunJson<ReservationRunLedger>(join(item.runDir, "ledger.json"))
    await writeRunJsonAtomic(join(item.runDir, "ledger.json"), {
      ...ledger,
      queued: false,
      hardDeadlineAt: HARD_DEADLINE_AT + 600_000,
      deadlineAt: HARD_DEADLINE_AT + 600_100,
    })
    expect(await reconcile(item)).toEqual([{ runId: "run-orphan", outcome: "merged" }])
    expect(await events(item)).toEqual(["recovered", "merged"])
  }, 30_000)

  test("#given this attempt's child recorded a clean exit before the deadline #when reconciled #then the tip is recovered and merged once", async () => {
    // given
    const item = await deadSupervisorRun(CLEAN_EXIT)

    // when
    const results = await reconcile(item)

    // then
    expect(results).toEqual([{ runId: "run-orphan", outcome: "merged" }])
    expect(existsSync(join(item.identity.paths.repo, "system", "orphan.md"))).toBe(true)
    expect(await events(item)).toEqual(["recovered", "merged"])
  }, 30_000)

  test.each(["before", "during"])(
    "#given a clean automatic dream exit #when dreams turn off %s recovery validation #then discard it without a budget miss",
    async (when) => {
      let checks = 0
      const { identity, repo, ledger, store, runDir } = await deadSupervisorRun(CLEAN_EXIT, "dream")
      const disabled: string[] = []
      await reconcileReflectionRuns({
        identity,
        reservation: store,
        now: () => HARD_DEADLINE_AT + 60_000,
        getPidLiveness: () => "dead",
        automaticDream: {
          disabled: () => when === "before" || ++checks > 1,
          warnHeld: () => {
            throw new Error("Unexpected hold")
          },
          logDisabled: (id) => disabled.push(id),
        },
      })
      expect(await readRunJson(join(runDir, "final.json"))).toMatchObject({
        outcome: "no_changes",
        reason: "stale_dream",
      })
      expect(await repo.head()).toBe(ledger.baseSha)
      expect((await store.readState()).active).toBeUndefined()
      expect(disabled).toEqual([ledger.runId])
      expect((await readMemoryReceipts(identity.paths.runtime, {})).receipts).toContainEqual(
        expect.objectContaining({ runId: ledger.runId, event: "no_changes", reason: "stale_dream" }),
      )
      const misses: unknown[] = []
      await deliverDreamBudgetMiss(identity.paths, (miss) => {
        misses.push(miss)
      })
      expect(misses).toHaveLength(0)
    },
  )

  test.each(["dream", "reflection"] as const)(
    "#given a clean %s exit with every edit refused #when the supervisor stops before saving the outcome #then recovery reports the refusal",
    async (kind) => {
      // given
      const item = await deadSupervisorRun(CLEAN_EXIT, kind)
      const { identity, repo, ledger, store } = item
      const path = "system/base.md"
      const original = await readFile(join(repo.dir, path), "utf8")
      const { totalTokens } = await estimateSystemTokens(repo.dir)
      if (kind === "dream") expect(totalTokens).toBeGreaterThan(2)

      // when
      const results = await reconcile(item)

      // then
      expect(results).toEqual([{ runId: ledger.runId, outcome: "no_changes" }])
      expect(await repo.head()).toBe(ledger.baseSha)
      expect(await readFile(join(repo.dir, path), "utf8")).toBe(original)
      expect((await store.readState()).active).toBeUndefined()
      const completion = await readReflectionCompletion(join(identity.paths.reflection, "completions"), ledger.runId)
      expect(completion).toMatchObject({ outcome: "no_changes", droppedCount: 1, droppedPaths: [path] })
      if (kind === "dream") {
        expect(completion?.reason).toBe("budget_not_met")
        const misses: unknown[] = []
        await deliverDreamBudgetMiss(identity.paths, (miss) => {
          misses.push(miss)
        })
        expect(misses).toMatchObject([{ totalTokens, targetTokens: 1, at: CLEAN_EXIT.finishedAt }])
      }
    },
  )

  test.each([
    ["no exit record", undefined],
    ["a record that parses to null", null],
    ["a record from another attempt", { ...CLEAN_EXIT, attempt: 2 }],
    ["a record from another run", { ...CLEAN_EXIT, runId: "run-other" }],
    ["a clean exit after the hard deadline", { ...CLEAN_EXIT, finishedAt: "2026-08-10T00:11:00.000Z" }],
    ["a clean exit the bootstrap marked timed out", { ...CLEAN_EXIT, timedOut: true }],
    ["a finish time before the run started", { ...CLEAN_EXIT, finishedAt: "2000-01-01T00:00:00.000Z" }],
    ["a numeric finish time", { ...CLEAN_EXIT, finishedAt: 5 }],
    // Date.parse reads a one-element array as its string, inside the run window: only the string-type guard refuses it.
    ["an array finish time", { ...CLEAN_EXIT, finishedAt: [CLEAN_EXIT.finishedAt] }],
    ["a non-zero exit", { ...CLEAN_EXIT, code: 1 }],
  ] as const)(
    "#given %s #when reconciled #then nothing is recovered and the run fails without merging",
    async (_label, childExit) => {
      // given
      const item = await deadSupervisorRun(childExit)

      // when
      const results = await reconcile(item)

      // then
      expect(results).toEqual([{ runId: "run-orphan", outcome: "failed" }])
      expect(existsSync(join(item.identity.paths.repo, "system", "orphan.md"))).toBe(false)
      expect(await events(item)).toEqual(["failed"])
      expect((await item.store.readState()).active).toBeUndefined()
    },
    30_000,
  )
})
