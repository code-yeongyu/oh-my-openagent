import {
  buildLiveStatsTokens,
  recoveryPresentation,
  excerptRendererText,
  formatStatusTarget,
  formatTargetWithModel,
  normalizeRendererText,
  rendererVisibleWidth,
  selectLiveActivityVerb,
  taskIdentityLabel,
  type TaskRecord,
  type TaskRunStats,
  type TaskStatus,
} from "@oh-my-opencode/senpi-task"
import { loadingSpinnerFrame } from "@oh-my-opencode/utils/loading-spinner"

import type { PulseTheme } from "../pulse-mark"
import { HOST_PADDING, paintLiveRow, paintMark } from "./status-row-paint"

const MAX_WIDGET_ROWS = 5
const WIDGET_LINE_MAX = 70
const LIVE_WIDGET_LINE_MAX = 220
const PROGRESS_HEAD_MAX = 60
const LIVE_IDENTITY_MAX = 80
const LIVE_IDENTITY_MIN = 12
const LIVE_TARGET_MIN = 20
const LIVE_ACTIVITY_MIN = 8
const LIVE_SEPARATOR_WIDTH = 3
// A parked child is not working, so its row gets a still mark instead of a spinner frame.
const SUSPENDED_MARK = "‖"

const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set(["completed", "error", "cancelled", "interrupted", "lost"])

export function isTerminal(status: TaskStatus): boolean {
  return TERMINAL_STATUSES.has(status)
}

/**
 * Whether a live child is parked rather than running here. The side panel's rule: a host that gave
 * up records `suspension_reason`, while an ordinary suspension (the parent session ended or
 * restarted) shows up only as a residency other than `resident`. Only a child that has not
 * finished can be parked; a finished child is `evicted` or `disposed` and keeps its own status.
 */
export function isSuspended(record: TaskRecord): boolean {
  return !isTerminal(record.status) && recoveryPresentation(record) !== undefined
}

function statusLabel(record: TaskRecord): string {
  return recoveryPresentation(record)?.state ?? normalizeRendererText(record.status)
}

function optionalRendererText(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const normalized = normalizeRendererText(value)
  return normalized.length === 0 ? undefined : normalized
}

// One target for every row shape: the shared status-line grammar (`category:<n>(<model>:<effort>)`
// | `agent:<n>(<model>:<effort>)`), so agent-routed rows read exactly like category-routed rows.
function recordStatusTarget(record: TaskRecord): string {
  return (
    formatStatusTarget({
      category: record.category,
      agentType: record.agent_type,
      resolvedModel: record.resolved_model,
      effectiveModel: record.effective_model,
      model: record.model,
      fallbackCount: record.fallback_attempts?.length,
    }) ?? "task"
  )
}

function progressHead(record: TaskRecord): string | undefined {
  const normalized = optionalRendererText(record.final_response)
  if (normalized === undefined) return undefined
  return excerptRendererText(normalized, PROGRESS_HEAD_MAX)
}

export function formatTaskRow(record: TaskRecord): string {
  const identity = taskIdentityLabel({
    taskId: record.task_id,
    name: record.name,
    description: record.description,
    taskSummary: record.task_summary,
  })
  const parts = [identity]
  if (identity !== normalizeRendererText(record.task_id)) parts.push(`(${normalizeRendererText(record.task_id)})`)
  parts.push(recordStatusTarget(record))
  parts.push(`mode:${normalizeRendererText(record.execution_mode)}`, `status:${statusLabel(record)}`)
  if (record.pid !== undefined) parts.push(`pid:${record.pid}`)
  const progress = progressHead(record)
  if (progress !== undefined) parts.push(`progress:${progress}`)
  return parts.join(" ")
}

// The live widget shows work that is still running or parked. A finished child leaves it even when
// its handle stays resident (a team member waiting for mail): `/tasks` lists it and `task_send`
// revives it, and a revived child is non-terminal again, so its row returns (#12159).
function selectWidgetRecords(records: readonly TaskRecord[]): TaskRecord[] {
  return records.filter((record) => !isTerminal(record.status))
}

export function buildWidgetRows(records: readonly TaskRecord[]): string[] {
  const selected = selectWidgetRecords(records)
  if (selected.length === 0) return []
  const shown = selected.slice(0, MAX_WIDGET_ROWS).map((record) => formatCompactTaskRow(record, WIDGET_LINE_MAX, true))
  const overflow = selected.length - MAX_WIDGET_ROWS
  if (overflow > 0) shown.push(`+${overflow} more`)
  return shown
}

// The stats segment of the live row, drawn from the ONE shared builder so this grammar cannot
// drift from composeStatusLine: a run with no successful turn and no tool call renders no turn
// token, failed attempts render as their own counter, and spend follows reported cost.
function liveStatsTokens(stats: TaskRunStats | undefined): string[] {
  if (stats === undefined) return []
  const tokens = buildLiveStatsTokens(stats)
  return [tokens.turn, tokens.failed, tokens.spend, tokens.throughput].filter(
    (token): token is string => token !== undefined,
  )
}

// Fallback verb when no live activity has arrived for a background child: stats-derived, so a run
// with no successful turn reads "starting" - or "retrying" once a failure proved the child is
// alive - instead of claiming "running". Without stats the legacy "running" holds: the child is
// alive, but its turn facts are unknown here.
function defaultLiveActivity(stats: TaskRunStats | undefined): string {
  if (stats === undefined) return "running"
  return selectLiveActivityVerb({ turns: stats.turns, failedTurns: stats.failed_turns })
}

/** What one live row says, before a layout fits it to the terminal. */
export interface LiveRowCells {
  readonly mark: string
  /** Parked or paused: nothing runs, so there is no elapsed time. */
  readonly still: boolean
  readonly identity: string
  readonly target: string
  readonly stats: readonly string[]
  readonly activity: string
  readonly elapsed: string | undefined
}

function liveRowCells(
  record: TaskRecord,
  activity: string | undefined,
  now: number,
  stats: TaskRunStats | undefined,
): LiveRowCells {
  const suspended = isSuspended(record)
  // A child its run's Stop paused is not working either: a resident paused child has no recovery
  // presentation, so without this it read "running"/"starting" with a clock from its creation.
  const still = suspended || record.status === "paused"
  // A parked child shows no running time: the record has no park timestamp (`updated_at` moves with
  // every revival attempt), and a climbing timer is what made the row look alive.
  return {
    mark: still ? SUSPENDED_MARK : loadingSpinnerFrame(now),
    still,
    identity: liveTaskIdentity(record),
    target: recordStatusTarget(record),
    stats: liveStatsTokens(stats),
    activity: still
      ? normalizeRendererText(recoveryPresentation(record)?.text ?? statusLabel(record))
      : activity === undefined
        ? defaultLiveActivity(stats)
        : normalizeRendererText(activity),
    elapsed: still ? undefined : formatElapsed(record.created_at, now),
  }
}

function formatLiveBackgroundRow(cells: LiveRowCells, maxWidth: number): string {
  const { mark: frame, still, identity: fullIdentity, target: fullTarget, activity: fullActivity, elapsed } = cells
  const minimumPartsWidth = rendererVisibleWidth(
    `${frame} ${excerptRendererText(fullIdentity, LIVE_IDENTITY_MIN)} · ${excerptRendererText(fullTarget, LIVE_TARGET_MIN)} · ${excerptRendererText(fullActivity, LIVE_ACTIVITY_MIN)}${elapsed === undefined ? "" : ` · ${elapsed}`}`,
  )
  let remainingWidth = Math.max(0, maxWidth - minimumPartsWidth)
  const statsTokens = cells.stats.filter((token) => {
    const tokenWidth = rendererVisibleWidth(token) + LIVE_SEPARATOR_WIDTH
    if (tokenWidth > remainingWidth) return false
    remainingWidth -= tokenWidth
    return true
  })
  const activityWidth = Math.min(rendererVisibleWidth(fullActivity), LIVE_ACTIVITY_MIN + remainingWidth)
  remainingWidth -= Math.max(0, activityWidth - LIVE_ACTIVITY_MIN)
  // A parked row has no live activity to watch, so which child it is matters more than its route.
  let targetWidth: number
  let identityWidth: number
  if (still) {
    identityWidth = Math.min(LIVE_IDENTITY_MAX, rendererVisibleWidth(fullIdentity), LIVE_IDENTITY_MIN + remainingWidth)
    remainingWidth -= Math.max(0, identityWidth - LIVE_IDENTITY_MIN)
    targetWidth = Math.min(rendererVisibleWidth(fullTarget), LIVE_TARGET_MIN + remainingWidth)
  } else {
    targetWidth = Math.min(rendererVisibleWidth(fullTarget), LIVE_TARGET_MIN + remainingWidth)
    remainingWidth -= Math.max(0, targetWidth - LIVE_TARGET_MIN)
    identityWidth = Math.min(LIVE_IDENTITY_MAX, LIVE_IDENTITY_MIN + remainingWidth)
  }
  const context = [
    excerptRendererText(fullTarget, targetWidth),
    ...statsTokens,
    excerptRendererText(fullActivity, activityWidth),
    ...(elapsed === undefined ? [] : [elapsed]),
  ]
  const contextText = context.join(" · ")
  const identity = excerptRendererText(fullIdentity, identityWidth)
  return excerptRendererText(`${frame} ${identity} · ${contextText}`, maxWidth)
}

export function taskStatusDescription(record: TaskRecord): string {
  return (
    optionalRendererText(record.task_summary) ??
    optionalRendererText(record.description) ??
    optionalRendererText(record.name) ??
    normalizeRendererText(record.task_id)
  )
}

function liveTaskIdentity(record: TaskRecord): string {
  return taskStatusDescription(record)
}

function formatElapsed(createdAt: string, now: number): string {
  const startedAt = Date.parse(createdAt)
  const elapsedSeconds = Number.isFinite(startedAt) ? Math.max(0, Math.floor((now - startedAt) / 1_000)) : 0
  const minutes = Math.floor(elapsedSeconds / 60)
  const seconds = elapsedSeconds % 60
  return minutes === 0 ? `${seconds}s` : `${minutes}m ${seconds}s`
}

export function backgroundWidgetRows(
  records: readonly TaskRecord[],
  activity: ReadonlyMap<string, string>,
  now: number,
  liveStats?: (taskId: string) => TaskRunStats | undefined,
  maxWidth = LIVE_WIDGET_LINE_MAX,
  theme?: PulseTheme,
): string[] {
  const selected = selectWidgetRecords(records)
  if (selected.length === 0) return []
  const boundedWidth =
    Number.isFinite(maxWidth) && maxWidth > 0
      ? Math.min(LIVE_WIDGET_LINE_MAX, Math.floor(maxWidth))
      : LIVE_WIDGET_LINE_MAX
  const cells = selected
    .slice(0, MAX_WIDGET_ROWS)
    .map((record) => liveRowCells(record, activity.get(record.task_id), now, liveStats?.(record.task_id)))
  const nameWidth = Math.max(...cells.map((row) => rendererVisibleWidth(row.identity)))
  const shown = cells.map((row) => {
    if (theme === undefined) return formatLiveBackgroundRow(row, boundedWidth)
    const painted = paintLiveRow(row, { width: Math.floor(maxWidth), nameWidth, now, theme })
    if (painted !== undefined) return painted
    const line = formatLiveBackgroundRow(row, boundedWidth - HOST_PADDING)
    return line.startsWith(row.mark) ? paintMark(row, now, theme) + line.slice(row.mark.length) : line
  })
  const overflow = selected.length - MAX_WIDGET_ROWS
  if (overflow > 0) shown.push(`+${overflow} more`)
  return shown
}

function formatCompactTaskRow(record: TaskRecord, maxWidth: number, includeName: boolean): string {
  const context = compactTaskContext(record)
  const identityWidth = Math.max(0, maxWidth - rendererVisibleWidth(context) - 1)
  if (identityWidth === 0) return excerptRendererText(context, maxWidth)
  const identity = compactTaskIdentity(record, identityWidth, includeName)
  return excerptRendererText(`${identity}|${context}`, maxWidth)
}

function compactTaskIdentity(record: TaskRecord, maxWidth: number, includeName: boolean): string {
  if (!includeName) return excerptRendererText(record.task_id, maxWidth)
  return excerptRendererText(
    taskIdentityLabel({
      taskId: record.task_id,
      name: record.name,
      description: record.description,
      taskSummary: record.task_summary,
    }),
    maxWidth,
  )
}

function compactTaskContext(record: TaskRecord): string {
  return [
    excerptRendererText(recordStatusTarget(record), 46),
    excerptRendererText(record.execution_mode, 10),
    excerptRendererText(statusLabel(record), 9),
  ]
    .filter((part): part is string => part !== undefined)
    .join(" ")
}
