import { describe, expect, test } from "bun:test"

import {
  cancelPresentation,
  launchPresentation,
  STOP_UNCONFIRMED_WARNING,
  type CancelOutcome,
  type ListedTask,
  type TaskRecord,
  type TaskStatus,
} from "@oh-my-opencode/senpi-task"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { panelChildFromRecord } from "../side-panel/data/task-records"
import { buildAgentCardRows, buildAgentRows } from "../side-panel/sections/agents"
import { createPanelStore } from "../side-panel/store"
import { registerTaskCommands, type CommandManager } from "./commands"
import { wireHarness } from "./event-bridge.test-harness"
import { backgroundWidgetRows, buildWidgetRows, formatTaskRow } from "./status-row-format"
import { createTaskStatusUi } from "./status-ui"
import { taskSnapshot } from "./task-rpc-codec"

function baseRecord(overrides: Partial<TaskRecord> & { task_id: string; status: TaskStatus }): TaskRecord {
  return {
    parent_session_id: "session-a",
    root_session_id: "session-a",
    depth: 1,
    execution_mode: "process",
    runner_kind: "host-session",
    model: "anthropic/claude-sonnet-4-5",
    residency_state: "resident",
    created_at: "2026-12-22T07:00:00.000Z",
    updated_at: "2026-12-22T07:00:05.000Z",
    notification: { run_epoch: 0, notified_epoch: -1 },
    notify_on_terminal: true,
    task_summary: "Audit cancel surface",
    ...overrides,
  }
}

const CANCELLING_RECORD = baseRecord({
  task_id: "st_cancel_a",
  status: "running",
  cancel_requested: { requested_at: "2026-12-22T07:00:05.000Z", reason: "user cancel" },
})

const UNCONFIRMED_RECORD = baseRecord({
  task_id: "st_cancel_b",
  status: "running",
  cancel_requested: {
    requested_at: "2026-12-22T07:00:05.000Z",
    reason: "user cancel",
    unconfirmed_at: "2026-12-22T07:31:50.000Z",
    unconfirmed_reason: "host_unknown",
  },
})

describe("cancelling and stop-unconfirmed UI surfaces (#17620)", () => {
  test("#given cancelling and stop_unconfirmed records #when formatting /tasks and TUI widgets #then both states and the host warning render explicitly", () => {
    // given
    const now = Date.parse("2026-12-22T07:32:00.000Z")

    // when
    const cancellingRow = formatTaskRow(CANCELLING_RECORD)
    const unconfirmedRow = formatTaskRow(UNCONFIRMED_RECORD)
    const compactRows = buildWidgetRows([CANCELLING_RECORD, UNCONFIRMED_RECORD])
    const liveRows = backgroundWidgetRows([CANCELLING_RECORD, UNCONFIRMED_RECORD], new Map(), now, undefined, 220)

    // then
    expect(cancellingRow).toContain("status:cancelling")
    expect(unconfirmedRow).toContain("status:stop unconfirmed - retry")
    expect(unconfirmedRow).toContain(STOP_UNCONFIRMED_WARNING)
    expect(compactRows[0]).toContain("cancelling")
    expect(compactRows[1]).toContain("stop unconfirmed")
    expect(liveRows[0]).toContain("cancelling (waiting for host confirmation)")
    expect(liveRows[1]?.startsWith("!")).toBe(true)
    expect(liveRows[1]).toContain("stop unconfirmed - retry (may still run on host)")
    expect(liveRows[1]).not.toMatch(/\d+m \d+s/)
  })

  test("#given only a stop_unconfirmed background task #when syncing status UI #then no live spinner timer starts", () => {
    // given
    const widgets: Array<string[] | undefined> = []
    let scheduledTimers = 0
    const statusUi = createTaskStatusUi({
      manager: {
        list: () => [{ record: UNCONFIRMED_RECORD }],
        wasBackground: () => true,
      },
      runtime: {
        ui: () => ({
          setWidget: (_key, rows) => {
            widgets.push(rows)
          },
          setFooter: () => undefined,
          setStatus: () => undefined,
          notify: () => undefined,
          select: () => Promise.resolve(undefined),
          confirm: () => Promise.resolve(false),
        }),
        sessionId: () => "session-a",
        mode: () => "tui",
      },
      timers: {
        set: () => {
          scheduledTimers += 1
          return scheduledTimers
        },
        clear: () => undefined,
      },
      terminalWidth: () => 180,
      now: () => Date.parse("2026-12-22T07:32:00.000Z"),
    })

    // when
    statusUi.syncNow()

    // then
    expect(widgets.at(-1)?.[0]).toContain("stop unconfirmed - retry")
    expect(scheduledTimers).toBe(0)
  })

  test("#given cancelling and stop_unconfirmed records #when mapped to side panel and rendered #then heading, rows, and card show both states and warning", () => {
    // given
    const store = createPanelStore(() => Date.parse("2026-12-22T07:32:00.000Z"))
    store.upsertChild(panelChildFromRecord(CANCELLING_RECORD))
    store.upsertChild(panelChildFromRecord(UNCONFIRMED_RECORD))
    const { children } = store.state()

    // when
    const rows = buildAgentRows(children, Date.parse("2026-12-22T07:32:00.000Z"), 100)
    const unconfirmedChild = children.find((child) => child.id === UNCONFIRMED_RECORD.task_id)
    const cardRows = unconfirmedChild === undefined ? [] : buildAgentCardRows(unconfirmedChild, 0)

    // then
    expect(rows[0]?.text).toBe("AGENTS  1 cancelling · 1 unconfirmed · 0 done")
    expect(rows[1]?.text).toContain("◌ Audit cancel surface  cancelling")
    expect(rows[1]?.color).toBe("warning")
    expect(rows[2]?.text).toContain("! Audit cancel surface  unconfirmed (may run)")
    expect(rows[2]?.color).toBe("warning")
    expect(cardRows.map((row) => row.text).join("\n")).toContain("stop unconfirmed - retry")
    expect(cardRows.map((row) => row.text).join("\n")).toContain(STOP_UNCONFIRMED_WARNING)
  })

  test("#given cancel_pending from /task-kill #when user confirms kill #then it warns instead of falsely reporting cancelled and selector shows cancel state", async () => {
    // given
    const pi = new FakeExtensionAPI()
    const notifications: Array<{ readonly message: string; readonly type?: string }> = []
    const selectOptions: string[][] = []
    const manager: CommandManager = {
      list: (): readonly ListedTask[] => [{ record: UNCONFIRMED_RECORD }],
      cancelTask: (): Promise<CancelOutcome> =>
        Promise.resolve({
          kind: "cancel_pending",
          task_id: UNCONFIRMED_RECORD.task_id,
          previous_status: "running",
          reason: "host_unknown",
        }),
    }
    registerTaskCommands(pi, manager)
    const handler = pi.commands.find((entry) => entry.name === "task-kill")?.options["handler"] as (
      args: string,
      ctx: unknown,
    ) => Promise<void>

    // when
    await handler("", {
      mode: "tui",
      sessionManager: { getSessionId: () => "session-a" },
      ui: {
        select: (_title: string, options: string[]) => {
          selectOptions.push(options)
          return Promise.resolve(options[0])
        },
        confirm: () => Promise.resolve(true),
        notify: (message: string, type?: string) => notifications.push({ message, type }),
      },
    })

    // then
    expect(selectOptions[0]?.[0]).toContain("stop unconfirmed - retry")
    expect(notifications[0]?.type).toBe("warning")
    expect(notifications[0]?.message).toContain("may still be running")
    expect(notifications[0]?.message).not.toStartWith("Cancelled ")
  })

  test("#given cancelling A beside queued B #when rendered in widget and side panel #then B reads queued and heading never counts B as running", () => {
    // given
    const queuedB = baseRecord({
      task_id: "st_queued_b",
      status: "pending",
      task_summary: "Queued follow-up",
    })
    const now = Date.parse("2026-12-22T07:01:00.000Z")
    const store = createPanelStore(() => now)
    store.upsertChild(panelChildFromRecord(CANCELLING_RECORD))
    store.upsertChild(panelChildFromRecord(queuedB))

    // when
    const liveRows = backgroundWidgetRows([CANCELLING_RECORD, queuedB], new Map(), now, undefined, 220)
    const panelRows = buildAgentRows(store.state().children, now, 100)

    // then
    expect(liveRows[0]).toContain("cancelling (waiting for host confirmation)")
    expect(liveRows[1]).toContain("queued")
    expect(liveRows[1]).not.toContain("· running ·")
    expect(panelRows[0]?.text).toBe("AGENTS  1 queued · 1 cancelling · 0 done")
  })

  test("#given cancelling A beside queued B then stop_unconfirmed A beside running B #when omo.task.updated emits over RPC bridge #then Desktop payload carries cancel_state and pending status", async () => {
    // given
    const queuedB = baseRecord({ task_id: "st_queued_b", status: "pending", task_summary: "Queued follow-up" })
    const runningB = baseRecord({ task_id: "st_queued_b", status: "running", task_summary: "Queued follow-up" })
    const records: Record<string, TaskRecord> = {
      [CANCELLING_RECORD.task_id]: CANCELLING_RECORD,
      [queuedB.task_id]: queuedB,
    }
    const { pi, records: storeRecords, emitStoreMutation } = wireHarness("session-a", { records, withRpc: true })

    // when
    await pi.dispatch("session_start", {}, {})
    const firstTasks =
      (pi.rpcEvents.at(-1)?.data as { tasks?: Array<Record<string, unknown>> } | undefined)?.tasks ?? []

    // then
    expect(pi.rpcEvents.at(-1)?.name).toBe("omo.task.updated")
    expect(firstTasks.find((t) => t.task_id === CANCELLING_RECORD.task_id)).toMatchObject({
      status: "running",
      cancel_state: "cancelling",
    })
    expect(firstTasks.find((t) => t.task_id === queuedB.task_id)).toMatchObject({ status: "pending" })

    // when
    storeRecords[CANCELLING_RECORD.task_id] = { ...UNCONFIRMED_RECORD, task_id: CANCELLING_RECORD.task_id }
    storeRecords[queuedB.task_id] = runningB
    emitStoreMutation()
    const nextTasks = (pi.rpcEvents.at(-1)?.data as { tasks?: Array<Record<string, unknown>> } | undefined)?.tasks ?? []

    // then
    expect(pi.rpcEvents.at(-1)?.name).toBe("omo.task.updated")
    expect(nextTasks.find((t) => t.task_id === CANCELLING_RECORD.task_id)).toMatchObject({
      status: "running",
      cancel_state: "stop_unconfirmed",
      cancel_warning: STOP_UNCONFIRMED_WARNING,
    })
    expect(nextTasks.find((t) => t.task_id === queuedB.task_id)).toMatchObject({ status: "running" })
  })

  test("#given a process child waiting for host acceptance #when rendered across /tasks, widget, side panel, and omo.task.updated #then it shows waiting for host and never running", async () => {
    // given
    const waitingB = baseRecord({
      task_id: "st_wait_b",
      status: "pending",
      launch_state: "waiting_for_host",
      task_summary: "Task B waiting on host",
    })
    const now = Date.parse("2026-12-22T07:32:00.000Z")
    const store = createPanelStore(() => now)
    store.upsertChild(panelChildFromRecord(waitingB))
    const records: Record<string, TaskRecord> = {
      [UNCONFIRMED_RECORD.task_id]: UNCONFIRMED_RECORD,
      [waitingB.task_id]: waitingB,
    }
    const { pi } = wireHarness("session-a", { records, withRpc: true })

    // when
    await pi.dispatch("session_start", {}, {})
    const rpcTasks = (pi.rpcEvents.at(-1)?.data as { tasks?: Array<Record<string, unknown>> } | undefined)?.tasks ?? []
    const tasksRow = formatTaskRow(waitingB)
    const liveRows = backgroundWidgetRows([waitingB], new Map(), now, undefined, 220)
    const compactRows = buildWidgetRows([waitingB])
    const panelRows = buildAgentRows(store.state().children, now, 100)
    const waitingChild = store.state().children[0]
    const cardRows = waitingChild === undefined ? [] : buildAgentCardRows(waitingChild, now)

    // then
    expect(launchPresentation(waitingB)).toEqual({ state: "waiting_for_host", label: "waiting for host" })
    expect(tasksRow).toContain("status:waiting for host")
    expect(tasksRow).not.toContain("status:running")
    expect(liveRows[0]).toContain("waiting for host")
    expect(liveRows[0]).not.toContain("· running ·")
    expect(compactRows[0]).toContain("waiting for host")
    expect(panelRows[0]?.text).toBe("AGENTS  1 waiting · 0 done")
    expect(panelRows[1]?.text).toContain("◌ Task B waiting on host  waiting for host")
    expect(cardRows.map((row) => row.text).join("\n")).toContain("waiting for host")
    expect(rpcTasks.find((t) => t.task_id === waitingB.task_id)).toMatchObject({
      status: "pending",
      launch_state: "waiting_for_host",
    })
    expect(rpcTasks.find((t) => t.task_id === UNCONFIRMED_RECORD.task_id)).toMatchObject({
      status: "running",
      cancel_state: "stop_unconfirmed",
      cancel_warning: STOP_UNCONFIRMED_WARNING,
    })
  })

  test("#given cancelling and stop_unconfirmed records #when projected to RPC snapshot #then both expose explicit state and warning", () => {
    // given
    const cancelling = CANCELLING_RECORD
    const unconfirmed = UNCONFIRMED_RECORD

    // when
    const cancellingSnap = taskSnapshot(cancelling, undefined, undefined)
    const unconfirmedSnap = taskSnapshot(unconfirmed, undefined, undefined)

    // then
    expect(cancelPresentation(cancelling)?.state).toBe("cancelling")
    expect(cancelPresentation(unconfirmed)?.state).toBe("stop_unconfirmed")
    expect(cancellingSnap).toMatchObject({ status: "running", cancel_state: "cancelling" })
    expect(unconfirmedSnap).toMatchObject({
      status: "running",
      cancel_state: "stop_unconfirmed",
      cancel_warning: STOP_UNCONFIRMED_WARNING,
    })
  })
})
