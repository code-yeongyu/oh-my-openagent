import {
  assistantLastLine,
  excerptRendererText,
  formatToolActivity,
  HOST_TURN_RESUMED_EVENT,
  type ListScope,
  type ListedTask,
  type LiveRunStats,
  type ManagedChildEvent,
  type TaskRecord,
  type TaskRunStats,
} from "@oh-my-opencode/senpi-task"
import { delayToNextLoadingSpinnerFrame } from "@oh-my-opencode/utils/loading-spinner"

import { isPulseTheme } from "../pulse-mark"
import type { CapturedUi } from "./runtime-context"
import { backgroundWidgetRows, buildWidgetRows, isSuspended, isTerminal } from "./status-row-format"
import { createTreeCostFeed } from "./subagent-cost-feed"
import type { StoreMutation } from "./store-mutation-observer"

export { buildWidgetRows, formatTaskRow } from "./status-row-format"

const UI_KEY = "omo-task"
const DEFAULT_DEBOUNCE_MS = 250
type TimerHandle = ReturnType<typeof setTimeout> | number

// The manager read-seam the footer/widget need: a session-scoped task list. Matches TaskManager.list.
export interface StatusUiManager {
  list(scope: ListScope): readonly ListedTask[]
  // The public live-handle seams. Optional preserves the narrow list-only seam used by legacy tests.
  wasBackground?(taskId: string): boolean
  subscribeChild?(taskId: string, listener: (event: ManagedChildEvent) => void): () => void
  // In-flight turns/tools/tok-s for a live child; absent rows simply omit the stats tokens.
  runStatsSnapshot?(taskId: string): TaskRunStats | undefined
  // In-flight stats tagged with their run, for the footer's subagent tree cost (senpi#2471).
  liveRunStats?(taskId: string): LiveRunStats | undefined
}

// The captured-UI facts the sync reads: the live ui handle (undefined when none is captured, so every
// call no-ops), the scoping session id, and the run mode (UI is skipped outside "tui").
export interface StatusUiRuntime {
  ui(): CapturedUi | undefined
  sessionId(): string | undefined
  mode(): string | undefined
}

export interface StatusUiLogger {
  warn(message: string, details?: unknown): void
}

// Injectable timer seam so the 250ms debounce is deterministic under test; defaults to global timers.
export interface StatusUiTimers {
  set(callback: () => void, ms: number): TimerHandle
  clear(handle: TimerHandle): void
}

export interface TaskStatusUiDeps {
  readonly manager: StatusUiManager
  readonly runtime: StatusUiRuntime
  readonly debounceMs?: number
  readonly timers?: StatusUiTimers
  readonly logger?: StatusUiLogger
  readonly terminalWidth?: () => number | undefined
  // Local rendering time used by the live-refresh timer and deterministic tests.
  readonly now?: () => number
}

export interface TaskStatusUi {
  // Debounced refresh, driven by store transitions; coalesces a burst into one render.
  scheduleSync(): void
  // Immediate render (used on session/model events and internally by the debounce timer).
  syncNow(): void
  // One store mutation (from the store wrapper): updates the footer's subagent tree cost in place.
  observeRecord(change: StoreMutation): void
  // Cancel any pending debounce timer so shutdown does not leave a render scheduled past teardown.
  dispose(): void
}

const globalTimers: StatusUiTimers = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => clearTimeout(handle),
}

export function createTaskStatusUi(deps: TaskStatusUiDeps): TaskStatusUi {
  const timers = deps.timers ?? globalTimers
  const debounceMs = deps.debounceMs ?? DEFAULT_DEBOUNCE_MS
  const now = deps.now ?? Date.now
  const liveActivity = new Map<string, string>()
  const subscriptions = new Map<string, () => void>()
  let cachedRecords: readonly TaskRecord[] = []
  let recordsDirty = false
  let pending: TimerHandle | undefined
  let liveRefresh: TimerHandle | undefined
  const reportedRenderFaults = new Set<string>()
  const treeCost = createTreeCostFeed(deps)

  // Render runs from bare timer callbacks; an uncontained throw escapes as an uncaughtException
  // and kills the host process (the beta.20 pi-tui incident). Warn once per distinct fault so the
  // repaint timers cannot spam the log.
  function containRenderFault(run: () => void): void {
    try {
      run()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (reportedRenderFaults.has(message)) return
      reportedRenderFaults.add(message)
      deps.logger?.warn("omo-task status widget render failed; frame skipped", { error: message })
    }
  }

  function syncNow(): void {
    if (!refreshCachedRecords()) {
      clearLiveRefresh()
      return
    }
    renderCachedRecords()
  }

  function refreshCachedRecords(): boolean {
    const ui = deps.runtime.ui()
    if (ui === undefined) return false
    const mode = deps.runtime.mode()
    if (mode !== undefined && mode !== "tui") return false
    cachedRecords = scopedRecords(deps.manager, deps.runtime.sessionId())
    recordsDirty = false
    syncChildSubscriptions(cachedRecords)
    return true
  }

  function renderCachedRecords(): void {
    const ui = deps.runtime.ui()
    if (ui === undefined) {
      clearLiveRefresh()
      return
    }
    const mode = deps.runtime.mode()
    if (mode !== undefined && mode !== "tui") {
      clearLiveRefresh()
      return
    }
    const records = cachedRecords
    const background =
      deps.manager.wasBackground === undefined
        ? []
        : records.filter((record) => deps.manager.wasBackground?.(record.task_id) === true)
    const renderedAt = now()
    const liveStats = deps.manager.runStatsSnapshot?.bind(deps.manager)
    const terminalWidth = deps.terminalWidth?.() ?? process.stdout.columns
    const theme = isPulseTheme(ui.theme) ? ui.theme : undefined
    const rows =
      deps.manager.wasBackground === undefined
        ? buildWidgetRows(records)
        : backgroundWidgetRows(background, liveActivity, renderedAt, liveStats, terminalWidth, theme)
    if (rows.length === 0) {
      clearLiveRefresh()
      ui.setWidget(UI_KEY, undefined)
      return
    }
    ui.setWidget(UI_KEY, rows, { placement: "belowEditor" })
    // Only a live child needs the repaint; a parked one renders a still row.
    if (
      deps.manager.wasBackground !== undefined &&
      background.some((record) => !isTerminal(record.status) && !isSuspended(record))
    ) {
      scheduleLiveRefresh()
    } else clearLiveRefresh()
  }

  function scheduleSync(): void {
    // Store mutations happen synchronously before TaskManager starts the child. Attach here rather
    // than waiting for the debounced paint, otherwise a fast first tool_execution_start is lost.
    if (!refreshCachedRecords()) recordsDirty = true
    schedulePaint(true)
  }

  function paintLatestRecords(): void {
    if (recordsDirty) syncNow()
    else renderCachedRecords()
  }

  function schedulePaint(restartDebounce: boolean): void {
    // A live row already has a bounded repaint. Reuse it for child events or store mutations.
    if (liveRefresh !== undefined) return
    if (pending !== undefined) {
      if (!restartDebounce) return
      timers.clear(pending)
    }
    pending = timers.set(() => {
      pending = undefined
      containRenderFault(paintLatestRecords)
    }, debounceMs)
  }

  // Subscription sync runs synchronously on the records refreshCachedRecords just listed, so a
  // persisted background flag on the record already answers for that record: reloading it through
  // wasBackground would only repeat the store read list() just performed. A record without the
  // flag still goes through wasBackground, preserving promotion (including a promotion another
  // process persisted after this record was listed) and any in-memory-only background intent.
  function recordIsBackground(record: TaskRecord): boolean {
    return record.notify_on_terminal === true || deps.manager.wasBackground?.(record.task_id) === true
  }

  function syncChildSubscriptions(records: readonly TaskRecord[]): void {
    if (deps.manager.subscribeChild === undefined || deps.manager.wasBackground === undefined) return
    const activeBackgroundIds = new Set(
      records
        .filter((record) => !isTerminal(record.status) && recordIsBackground(record))
        .map((record) => record.task_id),
    )
    for (const [taskId, unsubscribe] of subscriptions) {
      if (activeBackgroundIds.has(taskId)) continue
      unsubscribe()
      subscriptions.delete(taskId)
      liveActivity.delete(taskId)
    }
    for (const taskId of activeBackgroundIds) {
      if (subscriptions.has(taskId)) continue
      subscriptions.set(
        taskId,
        deps.manager.subscribeChild(taskId, (event) => {
          const activity = activityFromEvent(event)
          if (activity === undefined) return
          liveActivity.set(taskId, activity)
          // This child is already subscribed. Coalesce its record refresh with the next paint
          // instead of synchronously scanning the entire task store on every activity event.
          recordsDirty = true
          schedulePaint(false)
        }),
      )
    }
  }

  function scheduleLiveRefresh(): void {
    if (liveRefresh !== undefined) return
    // A subscription can replay activity synchronously during a refresh. Its pending paint
    // is superseded by the live frame; keep the dirty flag so that frame refreshes the records.
    if (pending !== undefined) {
      timers.clear(pending)
      pending = undefined
    }
    const handle = timers.set(() => {
      timers.clear(handle)
      if (liveRefresh !== handle) return
      liveRefresh = undefined
      containRenderFault(paintLatestRecords)
    }, delayToNextLoadingSpinnerFrame(now()))
    liveRefresh = handle
  }

  function clearLiveRefresh(): void {
    if (liveRefresh === undefined) return
    timers.clear(liveRefresh)
    liveRefresh = undefined
  }

  function dispose(): void {
    treeCost.dispose()
    if (pending !== undefined) {
      timers.clear(pending)
      pending = undefined
    }
    clearLiveRefresh()
    for (const unsubscribe of subscriptions.values()) unsubscribe()
    subscriptions.clear()
    liveActivity.clear()
    cachedRecords = []
    recordsDirty = false
  }

  return {
    scheduleSync,
    syncNow: () =>
      containRenderFault(() => {
        treeCost.ensureSeeded()
        syncNow()
      }),
    observeRecord: (change) => containRenderFault(() => treeCost.observe(change)),
    dispose,
  }
}

function activityFromEvent(event: ManagedChildEvent): string | undefined {
  if (event.type === "tool_execution_start" && typeof event.toolName === "string") {
    return excerptRendererText(formatToolActivity(event.toolName, event.args ?? event.input), 32)
  }
  if (event.type === "tool_execution_end") return "running"
  // A host reattach found this child's turn in flight and it runs again on the new generation.
  if (event.type === HOST_TURN_RESUMED_EVENT) return "running"
  if (event.type === "message_end") {
    const line = assistantLastLine(event.message)
    return line === undefined ? undefined : excerptRendererText(line, 32)
  }
  return undefined
}

function scopedRecords(manager: StatusUiManager, sessionId: string | undefined): readonly TaskRecord[] {
  // Fail-closed: without a session id there is nothing to scope, so the footer/widget stay empty
  // rather than leaking every session's tasks.
  if (sessionId === undefined) return []
  return manager.list({ scope: "parent-session", session_id: sessionId }).map((entry) => entry.record)
}
