import { describe, expect, it } from "bun:test"

import {
  createChildProgress,
  HOST_TURN_RESUMED_EVENT,
  type ListedTask,
  type TaskRecord,
  type TaskStatus,
} from "@oh-my-opencode/senpi-task"

import { createMemoryFooterLive } from "../memory/status-live"
import { createUlwLoopFooterStatus } from "../ulw-loop/footer-status"
import type { CapturedUi } from "./runtime-context"
import { createTaskStatusUi, type StatusUiManager, type StatusUiTimers } from "./status-ui"

function listed(records: readonly TaskRecord[]): readonly ListedTask[] {
  return records.map((entry) => ({ record: entry }))
}

function record(overrides: Partial<TaskRecord> & { task_id: string; status: TaskStatus }): TaskRecord {
  return {
    parent_session_id: "session-a",
    root_session_id: "session-a",
    depth: 0,
    execution_mode: "in-process",
    model: "anthropic/claude-sonnet-4-6",
    residency_state: "resident",
    created_at: "2026-07-07T00:00:00.000Z",
    updated_at: "2026-07-07T00:00:01.000Z",
    notification: { run_epoch: 0, notified_epoch: -1 },
    notify_on_terminal: false,
    ...overrides,
  }
}

interface FakeUi extends CapturedUi {
  readonly statusCalls: Array<string | undefined>
  readonly widgetCalls: Array<{ content: string[] | undefined; placement: string | undefined }>
}

function fakeUi(): FakeUi {
  const statusCalls: Array<string | undefined> = []
  const widgetCalls: Array<{ content: string[] | undefined; placement: string | undefined }> = []
  return {
    statusCalls,
    widgetCalls,
    notify: () => undefined,
    setStatus: (_key, text) => statusCalls.push(text),
    setWidget: (_key, content, options) => widgetCalls.push({ content, placement: options?.placement }),
    select: () => Promise.resolve(undefined),
    confirm: () => Promise.resolve(false),
  }
}

describe("createTaskStatusUi.background progress", () => {
  it("#given a completed resident team member #when syncing #then the widget clears without a refresh timer", () => {
    // given
    const active = new Map<number, () => void>()
    const timers: StatusUiTimers = {
      set: (callback) => {
        active.set(1, callback)
        return 1
      },
      clear: (handle) => {
        if (typeof handle === "number") active.delete(handle)
      },
    }
    const member = record({
      task_id: "st_done",
      name: "team:12345678-1234-1234-1234-123456789abc:researcher",
      task_summary: "settled researcher",
      status: "completed",
    })
    const manager = {
      list: () =>
        listed([member, record({ task_id: "st_ordinary", task_summary: "ordinary task", status: "completed" })]),
      wasBackground: () => true,
      residentTaskIds: () => [member.task_id, "st_ordinary"],
    }
    const ui = fakeUi()
    const statusUi = createTaskStatusUi({
      manager,
      runtime: { ui: () => ui, sessionId: () => "session-a", mode: () => "tui" },
      timers,
    })

    // when
    statusUi.syncNow()

    // then
    expect(active.size).toBe(0)
    expect(ui.widgetCalls.at(-1)?.content).toBeUndefined()
  })

  it("#given an external kill marker #when restoring the last running record #then no background row remains", () => {
    const ui = fakeUi()
    const task = record({ task_id: "st_killed", status: "running", killed: true })
    const statusUi = createTaskStatusUi({
      manager: { list: () => listed([task]), wasBackground: () => true },
      runtime: { ui: () => ui, sessionId: () => "session-a", mode: () => "tui" },
    })
    statusUi.syncNow()
    statusUi.dispose()
    expect(ui.widgetCalls[0]?.content).toBeUndefined()
  })

  it("#given a paused background child #when killed #then its still row clears with no live timer", () => {
    let status: TaskStatus = "paused"
    const ui = fakeUi()
    const timers = new Set<() => void>()
    const statusUi = createTaskStatusUi({
      manager: { list: () => listed([record({ task_id: "st_paused", status })]), wasBackground: () => true },
      runtime: { ui: () => ui, sessionId: () => "session-a", mode: () => "tui" },
      timers: {
        set: (cb) => {
          timers.add(cb)
          return 1
        },
        clear: () => timers.clear(),
      },
    })
    statusUi.syncNow()
    expect(ui.widgetCalls.at(-1)?.content?.[0]).toContain("paused")
    expect(timers.size).toBe(0)
    status = "cancelled"
    statusUi.syncNow()
    expect(ui.widgetCalls.at(-1)?.content).toBeUndefined()
    expect(timers.size).toBe(0)
  })

  it("#given only suspended background children #when syncing #then no repaint timer runs", () => {
    // given one background child that is parked, not running
    const active = new Map<number, () => void>()
    const timers: StatusUiTimers = {
      set: (callback) => {
        active.set(1, callback)
        return 1
      },
      clear: (handle) => {
        if (typeof handle === "number") active.delete(handle)
      },
    }
    const parked = record({
      task_id: "st_parked",
      task_summary: "parked child",
      status: "running",
      residency_state: "persisted_only",
    })
    const manager = { list: () => listed([parked]), wasBackground: () => true }
    const ui = fakeUi()
    const statusUi = createTaskStatusUi({
      manager,
      runtime: { ui: () => ui, sessionId: () => "session-a", mode: () => "tui" },
      timers,
    })

    // when the widget syncs
    statusUi.syncNow()

    // then the row is painted once without scheduling a live repaint
    expect(ui.widgetCalls.at(-1)?.content?.[0]).toContain("parked child")
    expect(active.size).toBe(0)
  })

  it("#given an idle parent with a running background task #when time advances quietly #then live status refreshes", () => {
    // given
    let currentTime = 0
    const active = new Map<number, () => void>()
    const delays: number[] = []
    let nextHandle = 1
    const timers: StatusUiTimers = {
      set: (callback, delay) => {
        delays.push(delay)
        const handle = nextHandle++
        active.set(handle, callback)
        return handle
      },
      clear: (handle) => {
        if (typeof handle === "number") active.delete(handle)
      },
    }
    const task = record({
      task_id: "st_idle",
      name: "Idle child",
      status: "running",
      category: "quick",
      created_at: new Date(currentTime).toISOString(),
    })
    let stats = { runtime_ms: 0, turns: 1, tool_calls: 2, tokens_per_second: 40 }
    let listCalls = 0
    const manager: StatusUiManager = {
      list: () => {
        listCalls += 1
        return listed([
          task,
          record({
            task_id: "st_earlier",
            name: "Earlier child",
            status: "running",
            created_at: new Date(-180).toISOString(),
          }),
        ])
      },
      wasBackground: () => true,
      subscribeChild: () => () => undefined,
      runStatsSnapshot: () => stats,
    }
    const ui = fakeUi()
    const statusUi = createTaskStatusUi({
      manager,
      runtime: { ui: () => ui, sessionId: () => "session-a", mode: () => "tui" },
      timers,
      now: () => currentTime,
    })
    statusUi.syncNow()
    const first = ui.widgetCalls.at(-1)?.content?.[0] ?? ""
    expect(listCalls).toBe(1)

    // when
    currentTime += 1_000
    stats = { runtime_ms: 1_000, turns: 2, tool_calls: 3, tokens_per_second: 42 }
    expect(active.size).toBe(1)
    for (const callback of [...active.values()]) callback()
    const second = ui.widgetCalls.at(-1)?.content?.[0] ?? ""

    // then
    expect(first).toContain("turn 1 (2 tools)")
    expect(first).toContain("40 tok/s")
    expect(first).toContain("0s")
    expect(second).toContain("turn 2 (3 tools)")
    expect(second).toContain("42 tok/s")
    expect(second).toContain("1s")
    expect(first).toStartWith("⠋ Idle child")
    expect(second).toStartWith("⠙ Idle child")
    expect(ui.widgetCalls.at(-1)?.content?.[1]).toStartWith("⠙ Earlier child")
    expect(delays).toEqual([90, 80])
    expect(listCalls).toBe(1)
  })

  it("repaints staggered task, memory, and ultrawork spinners at the same wall-clock boundaries", () => {
    let wallTime = 0
    const now = () => wallTime
    const pending = new Map<number, { callback: () => void; due: number }>()
    let nextHandle = 0
    const timers: StatusUiTimers = {
      set(callback, delay) {
        const handle = nextHandle++
        pending.set(handle, { callback, due: wallTime + delay })
        return handle
      },
      clear(handle) {
        if (typeof handle === "number") pending.delete(handle)
      },
    }
    function advanceTo(target: number): void {
      for (;;) {
        const next = [...pending].sort(([, a], [, b]) => a.due - b.due)[0]
        if (next === undefined || next[1].due > target) break
        const [handle, { callback, due }] = next
        pending.delete(handle)
        wallTime = due
        callback()
      }
      wallTime = target
    }

    const frames: Record<"task" | "memory" | "loop", Array<[number, string | undefined]>> = {
      task: [],
      memory: [],
      loop: [],
    }
    const taskUi: CapturedUi = {
      ...fakeUi(),
      setWidget: (_key, rows) => frames.task.push([now(), rows?.[0]?.split(" ")[0]]),
    }
    const task = record({ task_id: "st_phase", name: "Phase child", status: "running" })
    const widget = createTaskStatusUi({
      manager: { list: () => listed([task]), wasBackground: () => true },
      runtime: { ui: () => taskUi, sessionId: () => "session-a", mode: () => "tui" },
      timers,
      now,
    })
    const footer = createMemoryFooterLive({ timers, now })
    const loop = createUlwLoopFooterStatus({ timers, now, isGoalActive: () => true })

    advanceTo(20)
    widget.syncNow()
    advanceTo(100)
    footer.setActive("phase", true, {
      setStatus: (_key, text) => frames.memory.push([now(), text?.split(" ")[1]]),
    })
    advanceTo(150)
    loop.sync(
      { ui: { setStatus: (_key: string, text?: string) => frames.loop.push([now(), text?.split(" ")[1]]) } },
      true,
    )
    advanceTo(359)

    const shared: typeof frames.task = [
      [180, "⠹"],
      [270, "⠸"],
    ]
    expect(frames).toEqual({
      task: [[20, "⠋"], [90, "⠙"], ...shared],
      memory: [[100, "⠙"], ...shared],
      loop: [[150, "⠙"], ...shared],
    })
    widget.dispose()
    footer.dispose()
    loop.dispose()
  })

  it("#given a child before its first turn #when a host reattach resumes its turn #then both the footer progress line and the status row read running instead of starting", () => {
    // given: no successful turn and no tool yet, so the stats-derived verb is "starting"
    const active = new Map<number, () => void>()
    let nextHandle = 1
    const timers: StatusUiTimers = {
      set: (callback) => {
        const handle = nextHandle++
        active.set(handle, callback)
        return handle
      },
      clear: (handle) => {
        if (typeof handle === "number") active.delete(handle)
      },
    }
    const task = record({ task_id: "st_reattached", name: "c0", status: "running", category: "quick" })
    const listeners = new Map<string, (event: { readonly type: string }) => void>()
    const manager: StatusUiManager = {
      list: () => listed([task]),
      wasBackground: () => true,
      subscribeChild: (taskId, listener) => {
        listeners.set(taskId, listener)
        return () => listeners.delete(taskId)
      },
      runStatsSnapshot: () => ({ runtime_ms: 11_000, turns: 0, tool_calls: 0 }),
    }
    const ui = fakeUi()
    const statusUi = createTaskStatusUi({
      manager,
      runtime: { ui: () => ui, sessionId: () => "session-a", mode: () => "tui" },
      timers,
      terminalWidth: () => 140,
      now: () => Date.parse("2026-07-07T00:00:11.000Z"),
    })
    // The task tool's live progress line (the footer of a running task call) for the same child.
    const progress = createChildProgress("st_reattached", { category: "quick" }, 0, () => 11_000)
    statusUi.syncNow()
    expect(ui.widgetCalls.at(-1)?.content?.[0]).toContain("· starting ·")
    expect(progress.details().progress.activity).toEndWith("· starting")

    // when - the one event a reattach emits reaches both surfaces
    listeners.get("st_reattached")?.({ type: HOST_TURN_RESUMED_EVENT })
    progress.accept({ type: HOST_TURN_RESUMED_EVENT })
    for (const callback of [...active.values()]) callback()

    // then
    const row = ui.widgetCalls.at(-1)?.content?.[0] ?? ""
    expect(row).toContain("· running ·")
    expect(row).not.toContain("starting")
    expect(progress.details().progress.activity).toEndWith("· running")
    expect(progress.details().turns).toBe(0)
    statusUi.dispose()
  })

  it("#given a live refresh timer #when the final background task completes #then the timer stops", () => {
    // given
    const active = new Map<number, () => void>()
    let nextHandle = 1
    const timers: StatusUiTimers = {
      set: (callback) => {
        const handle = nextHandle++
        active.set(handle, callback)
        return handle
      },
      clear: (handle) => {
        if (typeof handle === "number") active.delete(handle)
      },
    }
    let task = record({ task_id: "st_finishing", status: "running" })
    const manager: StatusUiManager = {
      list: () => listed([task]),
      wasBackground: () => true,
      subscribeChild: () => () => undefined,
    }
    const ui = fakeUi()
    const statusUi = createTaskStatusUi({
      manager,
      runtime: { ui: () => ui, sessionId: () => "session-a", mode: () => "tui" },
      timers,
    })
    statusUi.syncNow()
    expect(active.size).toBe(1)

    // when
    task = record({ task_id: "st_finishing", status: "completed" })
    statusUi.scheduleSync()
    for (const callback of [...active.values()]) callback()

    // then
    expect(active.size).toBe(0)
    expect(ui.widgetCalls.at(-1)?.content).toBeUndefined()
  })

  it("#given two background children #when latest events arrive #then rows show identity, model, stats, activity, and elapsed time", () => {
    const active = new Map<number, () => void>()
    let nextHandle = 1
    const timers: StatusUiTimers = {
      set: (callback) => {
        const handle = nextHandle++
        active.set(handle, callback)
        return handle
      },
      clear: (handle) => {
        if (typeof handle === "number") active.delete(handle)
      },
    }
    const first = record({
      task_id: "st_first",
      name: "Investigate the unexpectedly long background child description",
      status: "running",
      category: "quick",
      model: "requested/model",
      resolved_model: {
        source: "category",
        provider: "chatgpt-subscription",
        model_id: "gpt-5.6-luna-fast",
        display: "chatgpt-subscription/gpt-5.6-luna-fast",
        reasoning_effort: "high",
      },
      fallback_attempts: [
        {
          source: "category",
          provider: "anthropic",
          model_id: "claude-haiku-4-5",
          display: "anthropic/claude-haiku-4-5",
        },
        {
          source: "category",
          provider: "chatgpt-subscription",
          model_id: "gpt-5.6-luna-fast",
          display: "chatgpt-subscription/gpt-5.6-luna-fast",
          reasoning_effort: "high",
        },
      ],
    })
    const second = record({
      task_id: "st_second",
      name: "Review tests",
      status: "running",
      agent_type: "explore",
      model: "requested/model",
      resolved_model: {
        source: "agent",
        provider: "chatgpt-subscription",
        model_id: "gpt-5.6-luna-fast",
        display: "chatgpt-subscription/gpt-5.6-luna-fast",
      },
    })
    const listeners = new Map<
      string,
      (event: { readonly type: string; readonly toolName?: string; readonly args?: unknown }) => void
    >()
    const manager: StatusUiManager = {
      list: () => listed([first, second]),
      wasBackground: () => true,
      subscribeChild: (taskId, listener) => {
        listeners.set(taskId, listener)
        return () => listeners.delete(taskId)
      },
      runStatsSnapshot: (taskId) =>
        taskId === "st_first"
          ? { runtime_ms: 65_000, turns: 3, tool_calls: 7, tokens_per_second: 42 }
          : { runtime_ms: 65_000, turns: 1, tool_calls: 2 },
    }
    const ui = fakeUi()
    const statusUi = createTaskStatusUi({
      manager,
      runtime: { ui: () => ui, sessionId: () => "session-a", mode: () => "tui" },
      timers,
      terminalWidth: () => 220,
      now: () => Date.parse("2026-07-07T00:01:05.000Z"),
    })

    statusUi.syncNow()
    listeners.get("st_first")?.({ type: "tool_execution_start", toolName: "read", args: { path: "src/foo.ts" } })
    listeners.get("st_second")?.({ type: "tool_execution_start", toolName: "bash", args: { command: "bun test" } })
    expect(active.size).toBe(1)
    for (const callback of [...active.values()]) callback()

    expect(ui.widgetCalls.at(-1)?.content).toEqual([
      "⠹ Investigate the unexpectedly long background child description · category:quick(chatgpt-subscription/gpt-5.6-luna-fast:high) · fallback:2 · turn 3 (7 tools) · 42 tok/s · read src/foo.ts · 1m 5s",
      "⠹ Review tests · agent:explore(chatgpt-subscription/gpt-5.6-luna-fast) · turn 1 (2 tools) · bash bun test · 1m 5s",
    ])
    // C1: the duplicated footer task status line is gone; widget rows are the only task surface.
    expect(ui.statusCalls).toHaveLength(0)
  })
})
