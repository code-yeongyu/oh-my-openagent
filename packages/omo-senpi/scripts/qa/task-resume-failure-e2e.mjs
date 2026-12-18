#!/usr/bin/env node
// Deliberate-stop lanes of the quit->resume proof (plan todo 22), split from task-resume-e2e.mjs
// under the 250 pure-LOC ceiling. Each lane pairs its doomed child with a finished witness so
// "not revived" is measured against a sibling that DID revive in the same resumed process.
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"

import { createSandbox } from "./drive.mjs"
import {
  childSessionHasAssistant,
  childSessionText,
  findTaskByName,
  pollUntil,
  recordFileExists,
  seedResumeProject,
  sessionIdFromEvents,
  taskEventText,
  taskStateDir,
} from "./resume-e2e-runtime.mjs"
import {
  CONTINUATION_MARKER,
  MIDTURN_CONTINUED_TOKEN,
  UNRELATED_SESSION_SCRIPT,
  cancelRun1Script,
  killRun1Script,
  lruRun1Script,
  IN_PROCESS_CHILDREN,
  resumeOmoConfig,
  resumeProbeScript,
  ttlRun1Script,
} from "./task-resume-e2e-scenarios.mjs"
import { startRun, verdict, witnessRevived, writeLaneLog } from "./task-resume-e2e.mjs"

const POLL_MS = 60_000

export async function runTaskResumeFailureScenarios(ctx) {
  await runCancelLane(ctx)
  await runKillLane(ctx)
  await runLruLane(ctx)
  await runTtlLane(ctx)
}

async function runCancelLane(ctx) {
  const sandbox = createSandbox()
  ctx.sandboxes.push(sandbox)
  seedResumeProject(sandbox, resumeOmoConfig(IN_PROCESS_CHILDREN))
  const sentinel1 = join(sandbox.root, "cancel-release-1")
  const run1 = startRun(ctx, sandbox, cancelRun1Script(sentinel1))
  const seeded = await pollUntil(
    () => ({
      cancelled: findTaskByName(sandbox, "cancelchild")?.status === "cancelled",
      witnessDone: findTaskByName(sandbox, "cancelwitness")?.status === "completed",
    }),
    (v) => v.cancelled && v.witnessDone,
    POLL_MS,
  )
  writeFileSync(sentinel1, "go\n")
  const result1 = await run1.completion
  writeLaneLog(ctx, "resume-cancel-run1", result1)
  ctx.checks.resume_cancel_setup = verdict(result1.status === 0 && seeded.cancelled && seeded.witnessDone)
  const cancelTask = findTaskByName(sandbox, "cancelchild")
  const logBefore = taskEventText(sandbox, cancelTask?.task_id ?? "")
  const sentinel2 = join(sandbox.root, "cancel-release-2")
  const run2 = startRun(
    ctx,
    sandbox,
    resumeProbeScript(sentinel2, "cancelwitness"),
    sessionIdFromEvents(result1.events),
  )
  const witnessUp = await pollUntil(
    () => witnessRevived(sandbox, "cancelwitness"),
    (v) => v === true,
    POLL_MS,
  )
  writeFileSync(sentinel2, "go\n")
  const result2 = await run2.completion
  writeLaneLog(ctx, "resume-cancel-run2", result2)
  const cancelAfter = findTaskByName(sandbox, "cancelchild")
  ctx.checks.resume_cancel_not_revived = verdict(
    result2.status === 0 &&
      cancelTask !== undefined &&
      cancelAfter?.status === "cancelled" &&
      cancelAfter?.residency_state !== "resident" &&
      taskEventText(sandbox, cancelTask.task_id) === logBefore &&
      witnessUp === true,
  )
}

async function runKillLane(ctx) {
  const sandbox = createSandbox()
  ctx.sandboxes.push(sandbox)
  seedResumeProject(sandbox, resumeOmoConfig(IN_PROCESS_CHILDREN))
  const sentinel1 = join(sandbox.root, "kill-release-1")
  const run1 = startRun(ctx, sandbox, killRun1Script(sentinel1))
  const seeded = await pollUntil(
    () => ({
      targetMidTurn: childSessionHasAssistant(sandbox, findTaskByName(sandbox, "killchild")?.task_id ?? ""),
      witnessDone: findTaskByName(sandbox, "killwitness")?.status === "completed",
    }),
    (v) => v.targetMidTurn && v.witnessDone,
    POLL_MS,
  )
  writeFileSync(sentinel1, "go\n")
  const result1 = await run1.completion
  writeLaneLog(ctx, "resume-kill-run1", result1)
  const killTask = findTaskByName(sandbox, "killchild")
  // Before the kill is written the target must be exactly what the resumed session revives on its own: suspended
  // mid-turn, so only the killed flag can keep it down.
  ctx.checks.resume_kill_setup = verdict(
    result1.status === 0 &&
      seeded.targetMidTurn &&
      seeded.witnessDone &&
      killTask?.status === "running" &&
      killTask.residency_state === "persisted_only" &&
      killTask.killed !== true,
  )
  const logBefore = taskEventText(sandbox, killTask?.task_id ?? "")
  let killedRecord
  if (killTask !== undefined) {
    const recordPath = join(taskStateDir(sandbox), "tasks", `${killTask.task_id}.json`)
    killedRecord = { ...JSON.parse(readFileSync(recordPath, "utf8")), killed: true }
    writeFileSync(recordPath, `${JSON.stringify(killedRecord, null, 2)}\n`)
  }
  const sentinel2 = join(sandbox.root, "kill-release-2")
  const run2 = startRun(ctx, sandbox, resumeProbeScript(sentinel2, "killwitness"), sessionIdFromEvents(result1.events))
  const witnessUp = await pollUntil(
    () => witnessRevived(sandbox, "killwitness"),
    (v) => v === true,
    POLL_MS,
  )
  writeFileSync(sentinel2, "go\n")
  const result2 = await run2.completion
  writeLaneLog(ctx, "resume-kill-run2", result2)
  // The whole record must be exactly what the kill wrote: a resumed session that so much as selects the killed child
  // for revival records its deferral on it, even when a later claim check refuses the revival itself.
  ctx.checks.resume_killed_not_revived = verdict(
    result2.status === 0 &&
      killedRecord !== undefined &&
      isDeepStrictEqual(findTaskByName(sandbox, "killchild"), killedRecord) &&
      taskEventText(sandbox, killTask?.task_id ?? "") === logBefore &&
      !childSessionText(sandbox, killTask?.task_id ?? "").includes(CONTINUATION_MARKER) &&
      witnessUp === true,
  )
}

async function runLruLane(ctx) {
  const sandbox = createSandbox()
  ctx.sandboxes.push(sandbox)
  seedResumeProject(sandbox, resumeOmoConfig({ ...IN_PROCESS_CHILDREN, residency_max_children: 1 }))
  const sentinel1 = join(sandbox.root, "lru-release-1")
  const run1 = startRun(ctx, sandbox, lruRun1Script(sandbox, sentinel1))
  const seeded = await pollUntil(
    () => ({
      evicted: findTaskByName(sandbox, "lruone")?.residency_state === "evicted",
      newestDone: findTaskByName(sandbox, "lrutwo")?.status === "completed",
    }),
    (v) => v.evicted && v.newestDone,
    POLL_MS,
  )
  writeFileSync(sentinel1, "go\n")
  const result1 = await run1.completion
  writeLaneLog(ctx, "resume-lru-run1", result1)
  const lruOne = findTaskByName(sandbox, "lruone")
  ctx.checks.resume_lru_setup = verdict(
    result1.status === 0 && seeded.evicted && seeded.newestDone && lruOne !== undefined,
  )
  const logBefore = taskEventText(sandbox, lruOne?.task_id ?? "")
  const sentinel2 = join(sandbox.root, "lru-release-2")
  const run2 = startRun(ctx, sandbox, resumeProbeScript(sentinel2, "lrutwo"), sessionIdFromEvents(result1.events))
  const newestUp = await pollUntil(
    () => witnessRevived(sandbox, "lrutwo"),
    (v) => v === true,
    POLL_MS,
  )
  writeFileSync(sentinel2, "go\n")
  const result2 = await run2.completion
  writeLaneLog(ctx, "resume-lru-run2", result2)
  ctx.checks.resume_lru_evict_not_revived = verdict(
    result2.status === 0 &&
      findTaskByName(sandbox, "lruone")?.residency_state === "evicted" &&
      taskEventText(sandbox, lruOne?.task_id ?? "") === logBefore &&
      newestUp === true,
  )
}

async function runTtlLane(ctx) {
  const sandbox = createSandbox()
  ctx.sandboxes.push(sandbox)
  seedResumeProject(sandbox, resumeOmoConfig({ ...IN_PROCESS_CHILDREN, ttl_ms: 1 }))
  const sentinel1 = join(sandbox.root, "ttl-release-1")
  const run1 = startRun(ctx, sandbox, ttlRun1Script(sandbox, sentinel1))
  const seeded = await pollUntil(
    () => ({
      targetDone: findTaskByName(sandbox, "ttlchild")?.status === "completed",
      witnessAssistant: childSessionHasAssistant(sandbox, findTaskByName(sandbox, "ttlwitness")?.task_id ?? ""),
    }),
    (v) => v.targetDone && v.witnessAssistant,
    POLL_MS,
  )
  writeFileSync(sentinel1, "go\n")
  const result1 = await run1.completion
  writeLaneLog(ctx, "resume-ttl-run1", result1)
  const ttlTask = findTaskByName(sandbox, "ttlchild")
  ctx.checks.resume_ttl_setup = verdict(
    result1.status === 0 && seeded.targetDone && seeded.witnessAssistant && ttlTask !== undefined,
  )
  const run2 = startRun(ctx, sandbox, UNRELATED_SESSION_SCRIPT)
  const result2 = await run2.completion
  writeLaneLog(ctx, "resume-ttl-run2", result2)
  const expunged =
    ttlTask !== undefined &&
    !recordFileExists(sandbox, ttlTask.task_id) &&
    taskEventText(sandbox, ttlTask.task_id) === ""
  ctx.checks.resume_ttl_expunged = verdict(
    result2.status === 0 && expunged && findTaskByName(sandbox, "ttlwitness") !== undefined,
  )
  const sentinel3 = join(sandbox.root, "ttl-release-3")
  const run3 = startRun(ctx, sandbox, resumeProbeScript(sentinel3), sessionIdFromEvents(result1.events))
  const continued = await pollUntil(
    () =>
      childSessionText(sandbox, findTaskByName(sandbox, "ttlwitness")?.task_id ?? "").includes(MIDTURN_CONTINUED_TOKEN),
    (v) => v === true,
    POLL_MS,
  )
  writeFileSync(sentinel3, "go\n")
  const result3 = await run3.completion
  writeLaneLog(ctx, "resume-ttl-run3", result3)
  ctx.checks.resume_ttl_not_revived = verdict(
    result3.status === 0 && ttlTask !== undefined && !recordFileExists(sandbox, ttlTask.task_id) && continued === true,
  )
}
