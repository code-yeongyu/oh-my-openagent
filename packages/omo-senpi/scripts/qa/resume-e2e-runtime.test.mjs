import { describe, expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"

import {
  findTaskByName,
  readTaskRecords,
  revivedAfterSuspend,
  sessionIdFromEvents,
  taskStateDir,
  holdUntilFile,
  holdUntilRecordStatus,
} from "./resume-e2e-runtime.mjs"
import { taskSendRevived } from "./task-resume-e2e.mjs"
import {
  CONTINUATION_MARKER,
  MIDTURN_CONTINUED_TOKEN,
  PING_TOKEN,
  PONG_TOKEN,
  cancelRun1Script,
  happyRun1Script,
  happyRun2Script,
  killRun1Script,
  lruRun1Script,
  resumeProbeScript,
  ttlRun1Script,
} from "./task-resume-e2e-scenarios.mjs"
import {
  CONTINUATION_MARKER as PROVIDER_CONTINUATION_MARKER,
  MIDTURN_CONTINUED_TOKEN as PROVIDER_MIDTURN_CONTINUED_TOKEN,
  PING_TOKEN as PROVIDER_PING_TOKEN,
  PONG_TOKEN as PROVIDER_PONG_TOKEN,
  isChild,
  routeChildStep,
} from "./task-resume-e2e-mock-provider.ts"

describe("token contract", () => {
  test("#given the scenarios module and the mock provider #when tokens compare #then they are identical", () => {
    expect(CONTINUATION_MARKER).toBe(PROVIDER_CONTINUATION_MARKER)
    expect(MIDTURN_CONTINUED_TOKEN).toBe(PROVIDER_MIDTURN_CONTINUED_TOKEN)
    expect(PING_TOKEN).toBe(PROVIDER_PING_TOKEN)
    expect(PONG_TOKEN).toBe(PROVIDER_PONG_TOKEN)
  })
})

describe("isChild", () => {
  const thread = { messages: [{ role: "user", content: "midturn-child first unit" }] }

  test("#given a turn in the task host's rpc process #when the thread has no identity line #then it is a child turn", () => {
    expect(isChild(thread, ["bun", "cli.js", "--mode", "rpc"])).toBe(true)
  })

  test("#given the print-mode parent #when the thread has no identity line #then it is a parent turn", () => {
    expect(isChild(thread, ["bun", "cli.js", "-p", "--mode", "json"])).toBe(false)
  })
})

describe("routeChildStep", () => {
  const childContext = (messages) => ({ messages })

  test("#given the continuation nudge as the last user message #when routing #then the mid-turn child finishes", () => {
    const context = childContext([
      { role: "user", content: "midturn-child first unit" },
      { role: "assistant", content: [{ type: "toolCall", name: "read" }] },
      { role: "user", content: `Your previous turn was ${CONTINUATION_MARKER}. Resume.` },
    ])
    expect(routeChildStep(context)).toEqual({ type: "text", text: MIDTURN_CONTINUED_TOKEN })
  })

  test("#given the unique ping as the last user message #when routing #then the pong proves steerability", () => {
    const context = childContext([
      { role: "user", content: "finished-child second unit" },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      { role: "user", content: `${PING_TOKEN} post-resume steerability probe` },
    ])
    const step = routeChildStep(context)
    expect(step.type).toBe("text")
    expect(step.text).toContain(PONG_TOKEN)
  })

  test("#given a mid-turn child prompt #when no assistant message exists #then turn one is an instant read", () => {
    const step = routeChildStep(childContext([{ role: "user", content: "midturn-child first unit" }]))
    expect(step).toEqual({ type: "tool_call", name: "read", arguments: { path: "mock-script.json" } })
  })

  test("#given a mid-turn child after its first tool result #when an assistant message exists #then it hangs mid-turn", () => {
    const context = childContext([
      { role: "user", content: "midturn-child first unit" },
      { role: "assistant", content: [{ type: "toolCall", name: "read" }] },
      { role: "toolResult", content: [{ type: "text", text: "file bytes" }] },
    ])
    expect(routeChildStep(context)).toEqual({ type: "hang" })
  })

  test("#given a finished child prompt #when routing #then a plain text completes it", () => {
    const step = routeChildStep(childContext([{ role: "user", content: "finished-child second unit" }]))
    expect(step.type).toBe("text")
  })
})

describe("sessionIdFromEvents", () => {
  test("#given a json event stream #when the session header is present #then its id is returned", () => {
    expect(sessionIdFromEvents([{ type: "session", id: "abc-123" }, { type: "message" }])).toBe("abc-123")
  })

  test("#given no session header #when extracting #then undefined", () => {
    expect(sessionIdFromEvents([{ type: "message" }])).toBeUndefined()
  })
})

describe("revivedAfterSuspend", () => {
  test("#given a suspend then a resident transition #when scanning the log #then revival is proven", () => {
    const log = [
      JSON.stringify({ type: "transition_applied", payload: { status: "running", residency_state: "resident" } }),
      JSON.stringify({ type: "suspended", payload: { reason: "quit" } }),
      JSON.stringify({ type: "transition_applied", payload: { status: "running", residency_state: "resident" } }),
    ].join("\n")
    expect(revivedAfterSuspend(log)).toBe(true)
  })

  test("#given no suspension #when scanning #then no revival", () => {
    const log = JSON.stringify({
      type: "transition_applied",
      payload: { status: "running", residency_state: "resident" },
    })
    expect(revivedAfterSuspend(log)).toBe(false)
  })

  test("#given only non-resident transitions after the suspend #when scanning #then no revival", () => {
    const log = [
      JSON.stringify({ type: "suspended", payload: { reason: "quit" } }),
      JSON.stringify({
        type: "transition_applied",
        payload: { status: "completed", residency_state: "persisted_only" },
      }),
    ].join("\n")
    expect(revivedAfterSuspend(log)).toBe(false)
  })

  test("#given a reconcile_reattached event after the suspend #when scanning #then revival is proven", () => {
    // The reconcile claim is a store.mutate CAS (no transition_applied line); the reattach event is
    // the durable revival signal for terminal witnesses that never run another turn.
    const log = [
      JSON.stringify({
        type: "transition_applied",
        payload: { status: "completed", residency_state: "persisted_only" },
      }),
      JSON.stringify({ type: "suspended", payload: { reason: "quit" } }),
      JSON.stringify({ type: "reconcile_reattached", payload: {} }),
    ].join("\n")
    expect(revivedAfterSuspend(log)).toBe(true)
  })
})

describe("taskSendRevived", () => {
  test("#given a task_send result reviving the finished child #when searching #then it matches", () => {
    const events = [
      {
        type: "tool_execution_end",
        toolName: "task_send",
        result: { details: { kind: "revived", task_id: "st_fin", run_epoch: 1 } },
      },
    ]
    expect(taskSendRevived(events, "st_fin")).toBe(true)
  })

  test("#given a revived result for a different task #when searching #then no match", () => {
    const events = [
      {
        type: "tool_execution_end",
        toolName: "task_send",
        result: { details: { kind: "revived", task_id: "st_other", run_epoch: 1 } },
      },
    ]
    expect(taskSendRevived(events, "st_fin")).toBe(false)
  })
})

// Runs a hold step's cell the way the parent's eval kernel does: the code body of an async function. The cell's
// `setTimeout` is shadowed so the test observes each poll wait: `polled(n)` settles when the cell parks on its
// n-th poll timer, i.e. after it evaluated its release condition as false n + 1 times.
function runHoldCell(step) {
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor
  const polls = []
  const pollAt = (index) => (polls[index] ??= Promise.withResolvers())
  let scheduled = 0
  const pollTimer = (callback, ms) => {
    pollAt(scheduled).resolve("polling")
    scheduled += 1
    return setTimeout(callback, ms)
  }
  const done = new AsyncFunction("setTimeout", step.arguments.code)(pollTimer)
  return { done, polled: (index) => pollAt(index).promise }
}

// Blocked = the cell re-checked its condition after a wait and parked again, before it settled. A cell that never
// polls settles first, so this fails instead of reading a pending promise.
async function expectBlocked(cell) {
  expect(await Promise.race([cell.polled(1), cell.done.then(() => "settled")])).toBe("polling")
}

describe("parent holds", () => {
  test("#given a release file #when the hold step runs #then it is an eval cell that returns only once the file exists", async () => {
    const root = mkdtempSync(join(tmpdir(), "resume-e2e-hold-"))
    try {
      const sentinel = join(root, "release-1")
      const step = holdUntilFile(sentinel)
      expect(step).toMatchObject({ type: "tool_call", name: "eval", arguments: { language: "js" } })
      const cell = runHoldCell(step)
      await expectBlocked(cell)
      writeFileSync(sentinel, "go\n")
      expect(await cell.done).toBe("released")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test("#given a record wait #when the record reaches the status #then the hold returns", async () => {
    const root = mkdtempSync(join(tmpdir(), "resume-e2e-hold-"))
    try {
      const sandbox = { cwd: join(root, "project"), agentDir: join(root, "agent") }
      const tasksDir = join(taskStateDir(sandbox), "tasks")
      // The engine resolves the agent dir, so on Windows the root gains a drive letter: compare resolved paths.
      const insideProjects = relative(resolve(sandbox.agentDir, "projects"), tasksDir)
      expect(isAbsolute(insideProjects) || insideProjects.split(sep)[0] === "..").toBe(false)
      mkdirSync(tasksDir, { recursive: true })
      const record = (status) => `${JSON.stringify({ task_id: "st_lru", name: "lruone", status })}\n`
      writeFileSync(join(tasksDir, "st_lru.json"), record("running"))
      const cell = runHoldCell(holdUntilRecordStatus(sandbox, "lruone", "completed"))
      await expectBlocked(cell)
      writeFileSync(join(tasksDir, "st_lru.json"), record("completed"))
      expect(await cell.done).toBe("released")
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  // senpi runs bash inside eval cells only: a scripted parent `bash` call answers "Tool bash not found" at once, so the
  // parent never holds, quits while its children are still starting, and every quit->resume check reads a dead child.
  test("#given every quit-resume parent script #when listing its tool calls #then none calls bash directly", () => {
    const sandbox = { cwd: "/tmp/project", agentDir: "/tmp/agent" }
    const scripts = [
      happyRun1Script("/tmp/s"),
      happyRun2Script("/tmp/s"),
      cancelRun1Script("/tmp/s"),
      killRun1Script("/tmp/s"),
      lruRun1Script(sandbox, "/tmp/s"),
      ttlRun1Script(sandbox, "/tmp/s"),
      resumeProbeScript("/tmp/s"),
    ]
    const names = scripts.flatMap((script) =>
      script.parentSteps.filter((step) => step.type === "tool_call").map((step) => step.name),
    )
    expect(names).toContain("eval")
    expect(names).not.toContain("bash")
  })
})

describe("store readers", () => {
  test("#given a fixture store #when reading records #then findTaskByName matches", () => {
    const root = mkdtempSync(join(tmpdir(), "resume-e2e-store-"))
    try {
      const sandbox = { cwd: join(root, "project"), agentDir: join(root, "agent") }
      const tasksDir = join(taskStateDir(sandbox), "tasks")
      expect(tasksDir.startsWith(join(root, "agent", "projects"))).toBe(true)
      mkdirSync(tasksDir, { recursive: true })
      writeFileSync(
        join(tasksDir, "st_one.json"),
        `${JSON.stringify({ task_id: "st_one", name: "midchild", status: "running", residency_state: "persisted_only" })}\n`,
      )
      writeFileSync(
        join(tasksDir, "st_two.json"),
        `${JSON.stringify({ task_id: "st_two", name: "finchild", status: "completed", residency_state: "resident" })}\n`,
      )
      expect(readTaskRecords(sandbox)).toHaveLength(2)
      expect(findTaskByName(sandbox, "midchild")?.task_id).toBe("st_one")
      expect(findTaskByName(sandbox, "missing")).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
