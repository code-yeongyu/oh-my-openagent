import { afterEach, expect, test } from "bun:test"
import { mkdir, readFile } from "node:fs/promises"
import { hostname } from "node:os"
import { join } from "node:path"

import { ReflectionReservationStore, runStaleLockReaper } from "@oh-my-opencode/memory-core"
import { writeRunJsonAtomic } from "./worker/run-artifacts"
import { runReceiptStamp } from "./worker/run-receipt-backfill"
import {
  cleanupStaleLockFixtures,
  deadPid,
  runReflect,
  staleLockFixture,
} from "./wiring-reflection-stale-lock.test-support"

afterEach(cleanupStaleLockFixtures)

// Any earlier final hides the newer ledger from the session scan, not only a failed one (#16844).
const EARLIER_OUTCOMES = ["failed", "timed_out", "merge_conflict", "no_changes"] as const

async function shadowedRun(attempt: number, launcherPid: number, earlierOutcome: string = "failed") {
  const item = await staleLockFixture()
  const runId = "reflection-run-3"
  const started = Date.now() - 600_000
  const prior = new Date(started - 86_400_000).toISOString()
  const store = new ReflectionReservationStore({
    identity: item.memoryIdentity,
    getJournal: async () => item.journal,
    config: { stepCount: 1, onCompaction: true },
    createRunId: () => runId,
    now: () => new Date(started),
    launcherIdentity: async () => ({ pid: launcherPid, hostname: hostname(), machineId: null, processStart: null }),
  })
  const request = { trigger: "manual" as const, conversationIds: ["session-1"], snapshots: [] }
  expect((await store.tryReserve(request)).status).toBe("active")
  const dir = join(item.paths.reflection, "runs", runId)
  await mkdir(dir, { recursive: true })
  const final = join(dir, "final.json")
  const outcome = join(dir, "outcome.json")
  await writeRunJsonAtomic(final, { version: 1, runId, outcome: earlierOutcome, finishedAt: prior })
  await writeRunJsonAtomic(outcome, {
    version: 1,
    runId,
    attempt: 1,
    finishedAt: prior,
    childExit: { code: 1, signal: null },
    timedOut: false,
  })
  await writeRunJsonAtomic(join(dir, "ledger.json"), {
    version: 1,
    runId,
    attempt,
    kind: "reflection",
    trigger: "manual",
    startedAt: new Date(started + 1).toISOString(),
    hardDeadlineAt: started + 60_000,
    terminationGraceMs: 100,
    deadlineAt: started + 60_100,
    mergePolicy: "auto",
    worktreeDir: join(item.paths.worktrees, runId),
    worktreeBranch: "unused",
    baseSha: "0".repeat(40),
    gitFilePath: join(dir, ".git"),
    gitFileSnapshot: "",
    commonConfigPath: join(dir, "config"),
    commonConfigSnapshot: null,
  })
  const evidence = () => Promise.all([final, outcome, join(dir, "ledger.json")].map((file) => readFile(file, "utf8")))
  return { item, request, runId, dir, evidence, doctor: () => runStaleLockReaper({ runtimeDir: item.paths.runtime }) }
}

test("backfill never attributes a failed final without a generation to a later ledger", async () => {
  const { dir } = await shadowedRun(1, await deadPid())
  expect(await runReceiptStamp(dir)).toBeUndefined()
})

test.each(EARLIER_OUTCOMES)(
  "repeated /reflect promotes a request only once when an older %s run reused the same attempt number",
  async (earlier) => {
    const { item, runId, evidence } = await shadowedRun(1, await deadPid(), earlier)
    const before = await evidence()
    const first = await runReflect(item)
    const second = await runReflect(item)
    expect(first).toContain(`the previous run ${runId} had stopped without releasing its lock`)
    expect(second).toContain("a run is already active")
    expect(item.launched.map((run) => run.runId)).toEqual(["reflection-run-64"])
    expect((await item.store.readState()).pending?.runId).toBe("reflection-run-65")
    expect((await item.journal.getState()).reflected_completed_steps).toBe(0)
    expect(await evidence()).toEqual(before)
  },
)

test.each(EARLIER_OUTCOMES)(
  "doctor releases a dead later attempt without consuming pending work or replacing an older %s final",
  async (earlier) => {
    const { item, runId, request, doctor, evidence } = await shadowedRun(2, await deadPid(), earlier)
    const before = await evidence()
    await item.store.tryReserve({ ...request, focus: "keep this request" })
    const pending = join(item.paths.reflection, "pending.json")
    const queued = await readFile(pending, "utf8")
    const first = await doctor()
    const second = await doctor()
    expect(first).toMatchObject({ action: "reaped", decision: { runId }, pendingKept: "reflection-run-64" })
    expect(second.action).toBe("none")
    expect(await readFile(pending, "utf8")).toBe(queued)
    expect((await item.store.readState()).active).toBeUndefined()
    expect(await evidence()).toEqual(before)
  },
)

test("a previous failure never releases a live launcher on either surface", async () => {
  const { item, runId, doctor } = await shadowedRun(2, process.pid)
  await runReflect(item)
  await runReflect(item)
  expect((await doctor()).before).toEqual({ state: "live", runId })
  expect((await item.store.readState()).active?.runId).toBe(runId)
  expect(item.launched).toEqual([])
})
