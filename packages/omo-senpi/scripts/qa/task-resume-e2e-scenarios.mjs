#!/usr/bin/env node
// Scripted parent turns + token contract for task-resume-e2e.mjs (lane-private). Child turns are
// content-routed inside task-resume-e2e-mock-provider.ts; these tokens MUST mirror the provider's
// constants (resume-e2e-runtime.test.mjs pins the equality).
import { holdUntilFile, holdUntilRecordStatus } from "./resume-e2e-runtime.mjs"

export const CONTINUATION_MARKER = "interrupted by a host process restart"
export const PING_TOKEN = "RESUME_PING_TOKEN"
export const PONG_TOKEN = "RESUME_PONG_TOKEN"
export const MIDTURN_CONTINUED_TOKEN = "MIDTURN_CONTINUED_TOKEN"
export const FINISHED_CHILD_TOKEN = "FINISHED_CHILD_DONE"

const text = (value) => ({ type: "text", text: value })
const spawnBackground = (prompt, name) => ({
  type: "tool_call",
  name: "task",
  arguments: { category: "mockcat", prompt, run_in_background: true, name },
})

export const RESUME_OMO_CONFIG = {
  categories: {
    mockcat: { description: "Local mock category pinned to the mock provider.", model: "omo-mock/mock-1" },
  },
}

export function resumeOmoConfig(taskOverrides) {
  return taskOverrides === undefined ? RESUME_OMO_CONFIG : { ...RESUME_OMO_CONFIG, task: taskOverrides }
}

// The quit->resume lanes prove IN-PROCESS suspension (a quit leaves each child persisted_only, no host pid), not task
// host behavior, so they pin the mode instead of following the engine's default, which runs children on the host.
export const IN_PROCESS_CHILDREN = { default_execution_mode: "in-process" }

// Run 1: spawn the mid-turn child and the finished child, then hold until the driver has observed
// both required states (midchild owns an assistant message, finchild completed) and releases the quit.
export function happyRun1Script(sentinel) {
  return {
    parentSteps: [
      spawnBackground("midturn-child first unit", "midchild"),
      spawnBackground("finished-child second unit", "finchild"),
      holdUntilFile(sentinel),
      text("run one settled, quitting"),
    ],
  }
}

// Run 2 (resume same session): steer the revived finished child with a unique probe, then hold
// until the driver observes the mid-turn child's continuation landing.
export function happyRun2Script(sentinel) {
  return {
    parentSteps: [
      {
        type: "tool_call",
        name: "task_send",
        arguments: { to: "finchild", message: `${PING_TOKEN} post-resume steerability probe` },
      },
      holdUntilFile(sentinel),
      text("run two settled, quitting"),
    ],
  }
}

// The doomed child must still be RUNNING when task_cancel lands (a completed child is a cancel
// noop), so it follows the mid-turn route: instant read, then a model-level hang.
export function cancelRun1Script(sentinel) {
  return {
    parentSteps: [
      spawnBackground("midturn-child doomed unit", "cancelchild"),
      { type: "tool_call", name: "task_cancel", arguments: { name: "cancelchild" } },
      spawnBackground("finished-child cancel witness", "cancelwitness"),
      holdUntilFile(sentinel),
      text("cancel run settled, quitting"),
    ],
  }
}

// The kill target follows the mid-turn route so the quit leaves it running + persisted_only: a child the session-start
// revival would continue on its own (the happy lane's midchild) unless the record carries killed:true. A completed
// target would prove nothing, since terminal children are never revived eagerly with or without the flag.
export function killRun1Script(sentinel) {
  return {
    parentSteps: [
      spawnBackground("midturn-child external kill target", "killchild"),
      spawnBackground("finished-child kill witness", "killwitness"),
      holdUntilFile(sentinel),
      text("kill run settled, quitting"),
    ],
  }
}

// Cap-1 LRU lane: the agent-side record wait guarantees lruone is a terminal idle resident before
// lrutwo's spawn forces the eviction (only terminal idle residents are evictable).
export function lruRun1Script(sandbox, sentinel) {
  return {
    parentSteps: [
      spawnBackground("lru-child oldest unit", "lruone"),
      holdUntilRecordStatus(sandbox, "lruone", "completed"),
      spawnBackground("lru-child newest unit", "lrutwo"),
      holdUntilFile(sentinel),
      text("lru run settled, quitting"),
    ],
  }
}

export function ttlRun1Script(sandbox, sentinel) {
  return {
    parentSteps: [
      spawnBackground("ttl-child expiring unit", "ttlchild"),
      spawnBackground("midturn-child ttl witness", "ttlwitness"),
      holdUntilRecordStatus(sandbox, "ttlchild", "completed"),
      holdUntilFile(sentinel),
      text("ttl run settled, quitting"),
    ],
  }
}

// Resume verification runs need no child spawns; the hold lets the witness revival land. A mid-turn witness revives at
// session start on its own; a finished one revives only when messaged (a resumed session never reattaches terminal
// children eagerly), so `witness` names the finished child this run revives with a probe.
export function resumeProbeScript(sentinel, witness) {
  const probe =
    witness === undefined
      ? []
      : [{ type: "tool_call", name: "task_send", arguments: { to: witness, message: `${PING_TOKEN} witness revival` } }]
  return {
    parentSteps: [...probe, holdUntilFile(sentinel), text("resume probe settled, quitting")],
  }
}

export const UNRELATED_SESSION_SCRIPT = {
  parentSteps: [text("unrelated session boot complete")],
}
