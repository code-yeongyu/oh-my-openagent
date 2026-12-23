import { describe, expect, it } from "bun:test"

import type { SessionShutdownEvent } from "@code-yeongyu/senpi"
import { OMO_SENPI_TASK_RPC_CHILD } from "@oh-my-opencode/senpi-task"
import type { TaskRecord } from "@oh-my-opencode/senpi-task"
import { wireHarness } from "./event-bridge.test-harness"

describe("event-bridge session_start recovery chain", () => {
  it("#given a resumed session with a revived record #when session_start fires #then the chain runs in the planned order with the session id threaded", async () => {
    const revived = { task_id: "task-revived" } as TaskRecord
    const { pi, order, reconcileCalls, notifyCalls, livenessCalls, resumptionCalls } = wireHarness("parent-session", {
      outcomes: [
        { task_id: "task-revived", kind: "resumed" },
        { task_id: "task-gone", kind: "resumed" },
      ],
      records: { "task-revived": revived },
      resumptionChannelCount: 2,
    })

    await pi.dispatch("session_start", {}, {})

    expect(order).toEqual([
      "capture",
      "onSessionStart",
      "reconcile",
      // Admission's status sync runs while the background recovery continues (#11335).
      "statusSync",
      "liveness:task-revived",
      "resumptionStart:2",
      "reclaim",
      "notify",
      "cleanup:start",
      "cleanup:end",
      "poll",
      "statusSync",
    ])
    expect(reconcileCalls).toEqual(["parent-session"])
    expect(notifyCalls).toEqual([{ sessionId: "parent-session", parentState: { kind: "idle" } }])
    expect(livenessCalls).toEqual(["task-revived"])
    expect(resumptionCalls).toEqual([2])
  })

  it("#given no captured session id #when session_start fires #then the legacy sweep still runs with undefined while the scoped notification branch is skipped", async () => {
    const { pi, order, reconcileCalls, notifyCalls, warnings } = wireHarness(undefined)

    await pi.dispatch("session_start", {}, {})

    expect(reconcileCalls).toEqual([undefined])
    expect(notifyCalls).toHaveLength(0)
    expect(order).toEqual([
      "capture",
      "onSessionStart",
      "reconcile",
      "statusSync",
      "resumptionStart:0",
      "reclaim",
      "cleanup:start",
      "cleanup:end",
      "poll",
      "statusSync",
    ])
    expect(warnings).toHaveLength(0)
  })

  it("#given a terminal child persisted before restart #when reconcile returns no outcome #then session_start still re-observes it for liveness", async () => {
    const terminal = {
      task_id: "task-terminal",
      parent_session_id: "parent-session",
    } as TaskRecord
    const { pi, livenessCalls } = wireHarness("parent-session", {
      outcomes: [],
      records: { "task-terminal": terminal },
    })

    await pi.dispatch("session_start", {}, {})

    expect(livenessCalls).toEqual(["task-terminal"])
  })

  it("#given expired records #when session_start fires #then the awaited ttl cleanup runs after notification reconcile and logs deletions", async () => {
    const { pi, order, infos } = wireHarness("parent-session", { cleanupDeleted: ["task-old"] })

    await pi.dispatch("session_start", {}, {})

    expect(order.indexOf("cleanup:start")).toBeGreaterThan(order.indexOf("notify"))
    expect(order.indexOf("poll")).toBeGreaterThan(order.indexOf("cleanup:end"))
    expect(infos).toHaveLength(1)
    expect(infos[0]?.message).toContain("ttl cleanup")
  })

  it("#given only a child session-dir override #when session_start fires #then parent recovery still reconciles", async () => {
    const previousSessionDir = process.env.SENPI_CODING_AGENT_SESSION_DIR
    delete process.env[OMO_SENPI_TASK_RPC_CHILD]
    process.env.SENPI_CODING_AGENT_SESSION_DIR = "/tmp/ordinary-session"
    try {
      const { pi, reconcileCalls } = wireHarness("parent-session")
      await pi.dispatch("session_start", {}, {})
      expect(reconcileCalls).toEqual(["parent-session"])
    } finally {
      if (previousSessionDir === undefined) delete process.env.SENPI_CODING_AGENT_SESSION_DIR
      else process.env.SENPI_CODING_AGENT_SESSION_DIR = previousSessionDir
    }
  })

  it("#given the dedicated marker and a captured child session #when session_start fires #then child recovery still reconciles and redelivers notifications", async () => {
    const previousMarker = process.env[OMO_SENPI_TASK_RPC_CHILD]
    process.env[OMO_SENPI_TASK_RPC_CHILD] = "1"
    try {
      const { pi, order, reconcileCalls, notifyCalls } = wireHarness("child-session")

      await pi.dispatch("session_start", {}, {})

      expect(reconcileCalls).toEqual(["child-session"])
      expect(notifyCalls).toEqual([{ sessionId: "child-session", parentState: { kind: "idle" } }])
      expect(order).toContain("cleanup:start")
      expect(order).toContain("poll")
      expect(order).toContain("statusSync")
    } finally {
      if (previousMarker === undefined) {
        delete process.env[OMO_SENPI_TASK_RPC_CHILD]
      } else {
        process.env[OMO_SENPI_TASK_RPC_CHILD] = previousMarker
      }
    }
  })

  it("#given the dedicated marker and no captured session #when session_start fires #then parent recovery is skipped", async () => {
    const previousMarker = process.env[OMO_SENPI_TASK_RPC_CHILD]
    process.env[OMO_SENPI_TASK_RPC_CHILD] = "1"
    try {
      const { pi, order, reconcileCalls } = wireHarness(undefined)

      await pi.dispatch("session_start", {}, {})

      expect(reconcileCalls).toHaveLength(0)
      expect(order).toEqual(["capture"])
    } finally {
      if (previousMarker === undefined) {
        delete process.env[OMO_SENPI_TASK_RPC_CHILD]
      } else {
        process.env[OMO_SENPI_TASK_RPC_CHILD] = previousMarker
      }
    }
  })
})

describe("event-bridge before_agent_start", () => {
  it("#given a preview followed by a real turn #when the usage bridge dispatches #then preview emits nothing and the real turn emits the once-per-session guidance", async () => {
    // given
    const { pi, order } = wireHarness("parent-session")
    const handler = pi.handlers.find((registration) => registration.event === "before_agent_start")

    expect(handler?.options).toEqual({ previewSafe: true })

    // when
    await pi.dispatch("before_agent_start", { type: "before_agent_start", preview: true }, {})
    expect(pi.messages).toEqual([])
    expect(order).toEqual([])
    const result = await pi.dispatch("before_agent_start", { type: "before_agent_start" }, {})

    // then: the guidance rides this turn before its prompt; a sendMessage would queue it behind a
    // streaming turn and wake one more turn with nothing to do (#16986)
    expect(result).toEqual([
      {
        message: expect.objectContaining({
          customType: "senpi-task.usage",
          display: false,
          placement: "before-prompt",
        }),
      },
    ])
    expect(pi.messages).toEqual([])
    expect(order).toEqual(["capture"])
  })
})

describe("event-bridge before_agent_start stale Stop release", () => {
  it("#given a run-pause bridge #when a preview and then real turns start #then only real turns release a stale Stop for their session, a release that never settles does not hold the turn, and a failed release is logged", async () => {
    // given
    const released: string[] = []
    const failure = Promise.withResolvers<void>()
    const results = [new Promise<void>(() => {}), failure.promise]
    const runPause = {
      restore: async () => {},
      reconciled: async () => {},
      changed: async () => {},
      releaseStale: (sessionId: string) => {
        released.push(sessionId)
        return results[released.length - 1] ?? Promise.resolve()
      },
    }
    const { pi, warnings } = wireHarness("parent-session", { runPause })

    // when: the first real turn's release never settles (a child resume port that never answers)
    await pi.dispatch("before_agent_start", { type: "before_agent_start", preview: true }, {})
    const firstTurn = await pi.dispatch("before_agent_start", { type: "before_agent_start" }, {})
    // then: the turn started anyway, and its usage guidance went out
    expect(firstTurn).toEqual([{ message: expect.objectContaining({ customType: "senpi-task.usage" }) }])

    // when: the next turn's release fails
    await pi.dispatch("before_agent_start", { type: "before_agent_start" }, {})
    failure.reject(new Error("resume port down"))
    // The bridge attached its handler during dispatch, so it runs before this later one.
    await failure.promise.catch(() => undefined)

    // then
    expect(released).toEqual(["parent-session", "parent-session"])
    expect(warnings).toEqual([
      { message: "omo-senpi task stale run Stop release failed", details: { error: "Error: resume port down" } },
    ])
  })
})

describe("event-bridge session_compact", () => {
  it("#given rejected, malformed, and accepted compactions #when they fire #then only accepted compaction forgets task-output status reads", async () => {
    const { pi, forgottenTaskOutputSessions } = wireHarness("parent-session")

    await pi.dispatch("session_compact", { type: "session_compact", accepted: false }, {})
    expect(forgottenTaskOutputSessions).toEqual([])

    await pi.dispatch("session_compact", { type: "session_compact" }, {})
    expect(forgottenTaskOutputSessions).toEqual([])

    await pi.dispatch("session_compact", { type: "session_compact", accepted: true }, {})
    expect(forgottenTaskOutputSessions).toEqual(["parent-session"])
  })
})

describe("event-bridge session_shutdown", () => {
  it("#given a session_shutdown with a captured session id #when the event fires #then it stops recovery before waiting for launches and suspends the session", async () => {
    const { pi, calls, order } = wireHarness("parent-session")

    await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" } as SessionShutdownEvent, {})

    expect(order).toEqual([
      "stopRecovery",
      "capture",
      "transition",
      "clearUi",
      "dispose",
      "leadShutdown",
      "resumptionShutdown:0",
      "settleLaunchesForShutdown",
      "suspend",
    ])
    expect(calls).toEqual([{ parentSessionId: "parent-session", reason: "quit" }])
  })

  // buildChildContext puts the child's own task id and state_dir = <task store>/children/<task id> into
  // its session context; only exactly that folder of THIS engine's store vouches for the id (ids are per-store).
  for (const [label, stateDir, expected] of [
    ["inside this engine's store", "/stores/proj/senpi-task/children/st_0000c0de", { ownTaskId: "st_0000c0de" }],
    ["inside another store", "/stores/other/senpi-task/children/st_0000c0de", {}],
    ["naming a different task", "/stores/proj/senpi-task/children/st_0000beef", {}],
  ] as const) {
    it(`#given a hosted child session whose context names its task with a state_dir ${label} #when it shuts down #then the suspension carries the task id only when the store matches`, async () => {
      const { pi, calls } = wireHarness("child-session", { stateDir: "/stores/proj/senpi-task" })
      Object.assign(pi, { sessionContext: { role: "child", task_id: "st_0000c0de", state_dir: stateDir } })

      await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" } as SessionShutdownEvent, {})

      expect(calls).toEqual([{ parentSessionId: "child-session", reason: "quit", ...expected }])
    })
  }

  it("#given a session_shutdown with no captured session id and no live handles #when the event fires #then nothing is suspended and nothing is warned", async () => {
    const { pi, calls, order, warnings } = wireHarness(undefined)

    await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "reload" } as SessionShutdownEvent, {})

    expect(order).toEqual([
      "stopRecovery",
      "capture",
      "transition",
      "clearUi",
      "dispose",
      "leadShutdown",
      "resumptionShutdown:0",
      "settleLaunchesForShutdown",
    ])
    expect(calls).toHaveLength(0)
    expect(warnings).toHaveLength(0)
  })

  it("#given a session_shutdown with no captured session id #when this engine holds live handles #then it suspends each owning parent session once and leaves foreign records alone", async () => {
    const owned = { task_id: "task-owned", parent_session_id: "parent-a" } as TaskRecord
    const sibling = { task_id: "task-sibling", parent_session_id: "parent-a" } as TaskRecord
    const foreign = { task_id: "task-foreign", parent_session_id: "parent-foreign" } as TaskRecord
    const { pi, calls, order } = wireHarness(undefined, {
      records: { "task-owned": owned, "task-sibling": sibling, "task-foreign": foreign },
      resident: ["task-owned", "task-sibling"],
    })

    await pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "reload" } as SessionShutdownEvent, {})

    expect(order.at(-1)).toBe("suspend")
    expect(calls).toEqual([{ parentSessionId: "parent-a", reason: "reload" }])
  })

  it("#given a session_shutdown with a missing reason #when the event fires #then it warns and does not suspend", async () => {
    const { pi, calls, warnings } = wireHarness("parent-session")

    await pi.dispatch("session_shutdown", { type: "session_shutdown" } as unknown as SessionShutdownEvent, {})

    expect(calls).toHaveLength(0)
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.message).toContain("reason")
  })
})
