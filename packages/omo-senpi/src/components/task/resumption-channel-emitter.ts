import type { OmoTaskSettings } from "@oh-my-opencode/omo-config-core"
import {
  awaitingInputDetails,
  isOwnedTeamMemberTask,
  resolveStateDir,
  type ListScope,
  type ListedTask,
  type StateDirConfig,
  type TaskRecord,
} from "@oh-my-opencode/senpi-task"
import { readDagNodeActivityAt } from "@oh-my-opencode/senpi-task/dag"

import type { ComponentLogger, SenpiExtensionAPI } from "../../extension/types"
import { isTerminal, taskStatusDescription } from "./status-row-format"

export const RESUMPTION_CHANNEL_STATE_EVENT = "wake_source_state"
const RESUMPTION_CHANNEL_SOURCE = "senpi-task"

/**
 * How long a child may write nothing to its transcript log before the waiting parent is told once. The log gets a line
 * per assistant message and tool call, so one long command is silent for all its run: test runs of up to an hour are
 * ordinary, and twice that is not.
 */
const CHILD_SILENCE_LIMIT_MS = 2 * 60 * 60_000

type ResumptionChannel = {
  readonly id: string
  readonly description: string
  readonly startedAtMs: number
}

type ChannelReport = {
  readonly channels: readonly ResumptionChannel[]
  /** senpi's `StalledWakeSourceItem`: children that cannot go on by themselves; an older senpi ignores the list. */
  readonly stalled: readonly { readonly id: string; readonly description: string; readonly reason: string }[]
  /** senpi's `SilentWakeSourceItem`. */
  readonly silent: readonly { readonly id: string; readonly description: string; readonly sinceMs: number }[]
}

const NOTHING_LIVE: ChannelReport = { channels: [], stalled: [], silent: [] }

export type ResumptionChannelClock = {
  readonly now: () => number
  /** Runs `run` once after `delayMs`, without keeping the process alive; the answer cancels it. */
  readonly after: (delayMs: number, run: () => void) => () => void
}

const SYSTEM_CLOCK: ResumptionChannelClock = {
  now: Date.now,
  after: (delayMs, run) => {
    const timer = setTimeout(run, delayMs)
    timer.unref()
    return () => clearTimeout(timer)
  },
}

type ResumptionChannelEmitterManager = {
  list(scope: ListScope): readonly ListedTask[]
  wasBackground(taskId: string): boolean
  readonly workpools?: { ownedTaskIds(): ReadonlySet<string> }
}

type OwnedTeamMemberResolver = (
  record: TaskRecord,
  sessionId: string | undefined,
  deps: { readonly stateDir: StateDirConfig; readonly taskSettings: OmoTaskSettings },
) => Promise<boolean>

export type ResumptionChannelEmitter = {
  emitIfChanged(): Promise<void>
  emitSessionStart(): Promise<void>
  emitShutdown(): Promise<void>
}

export type ResumptionChannelEmitterDeps = {
  readonly pi: SenpiExtensionAPI
  readonly manager: ResumptionChannelEmitterManager
  readonly sessionId: () => string | undefined
  readonly stateDir: StateDirConfig
  readonly settings: OmoTaskSettings
  readonly isOwnedTeamMember?: OwnedTeamMemberResolver
  readonly logger?: Pick<ComponentLogger, "warn">
  readonly clock?: ResumptionChannelClock
}

export function createResumptionChannelEmitter(deps: ResumptionChannelEmitterDeps): ResumptionChannelEmitter {
  const resolveOwnedTeamMember = deps.isOwnedTeamMember ?? isOwnedTeamMemberTask
  let active = false
  const clock = deps.clock ?? SYSTEM_CLOCK
  let lastPublished = ""
  let cancelSilenceCheck = () => {}
  let pending = Promise.resolve()
  let refreshQueued = false

  function enqueue(operation: () => Promise<void> | void): Promise<void> {
    pending = pending.then(operation, operation)
    return pending
  }

  async function snapshot(): Promise<ChannelReport> {
    const sessionId = deps.sessionId()
    if (sessionId === undefined) return NOTHING_LIVE
    const channels: ResumptionChannel[] = []
    const stalled: ChannelReport["stalled"][number][] = []
    const silent: ChannelReport["silent"][number][] = []
    const now = clock.now()
    let nextCheckMs: number | undefined
    // A workpool worker is claimed without a terminal notification, yet it is this session's child work (#10782).
    // An unreadable pool store must not cost this emission: it is logged once, and every record it can no longer
    // classify stays counted, so a store failure can delay "done" but never announce it while workers run.
    // The pool store is read once per snapshot, not once per record.
    let poolStoreReadable = true
    let poolTaskIds: ReadonlySet<string> | undefined
    const ownedByPool = (taskId: string): boolean => {
      if (!poolStoreReadable) return false
      if (poolTaskIds === undefined) {
        try {
          poolTaskIds = deps.manager.workpools?.ownedTaskIds() ?? new Set()
        } catch (error) {
          poolStoreReadable = false
          deps.logger?.warn(
            "resumption channels: workpool store unreadable, unclassified tasks stay counted this round",
            {
              error: error instanceof Error ? error.message : String(error),
            },
          )
          return false
        }
      }
      return poolTaskIds.has(taskId)
    }
    for (const { record } of deps.manager.list({ scope: "parent-session", session_id: sessionId })) {
      if (isTerminal(record.status)) continue
      const background = deps.manager.wasBackground(record.task_id) || ownedByPool(record.task_id)
      const owned = background
        ? false
        : await resolveOwnedTeamMember(record, sessionId, {
            stateDir: deps.stateDir,
            taskSettings: deps.settings,
          })
      if (!background && !owned && poolStoreReadable) continue
      const id = record.task_id
      const description = taskStatusDescription(record)
      const startedAtMs = Date.parse(record.created_at)
      channels.push({ id, description, startedAtMs })
      const awaitingInput = awaitingInputDetails(record)
      if (awaitingInput !== undefined) {
        stalled.push({ id, description, reason: awaitingInput.explanation })
        continue
      }
      const sinceMs = lastActivityMs(id, startedAtMs)
      const isSilent = now - sinceMs >= CHILD_SILENCE_LIMIT_MS
      if (isSilent) silent.push({ id, description, sinceMs })
      const checkInMs = isSilent ? CHILD_SILENCE_LIMIT_MS : sinceMs + CHILD_SILENCE_LIMIT_MS - now
      nextCheckMs = Math.min(nextCheckMs ?? checkInMs, checkInMs)
    }
    cancelSilenceCheck()
    cancelSilenceCheck = nextCheckMs === undefined ? () => {} : clock.after(nextCheckMs, checkSilence)
    return { channels, stalled, silent }
  }

  function checkSilence(): void {
    emitter.emitIfChanged().catch((error: unknown) => {
      deps.logger?.warn("resumption channels: the check for silent children failed", {
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }

  function lastActivityMs(taskId: string, startedAtMs: number): number {
    const writtenAt = readDagNodeActivityAt(resolveStateDir(deps.stateDir), taskId)
    return writtenAt === undefined ? startedAtMs : Math.max(startedAtMs, Date.parse(writtenAt))
  }

  // senpi reads `items` (WakeSourceStateItem: id, description, startedAtMs); `channels` stays for
  // existing readers. A change is a change of WHICH children are live, stalled or silent, not only how many.
  const keyOf = ({ channels, stalled, silent }: ChannelReport) =>
    JSON.stringify([
      channels.map(({ id }) => id),
      stalled.map(({ id, reason }) => [id, reason]),
      silent.map(({ id, sinceMs }) => [id, sinceMs]),
    ])

  function publish(report: ChannelReport): void {
    lastPublished = keyOf(report)
    const { channels, stalled, silent } = report
    deps.pi.events?.emit(RESUMPTION_CHANNEL_STATE_EVENT, {
      source: RESUMPTION_CHANNEL_SOURCE,
      // senpi#3864: children's work keeps the parent's lifecycle off "done" until it is delivered.
      kind: "children",
      activeCount: channels.length,
      items: channels,
      channels,
      // Always present, empty included: senpi reads an empty list as "this source watches its
      // children and none of them is blocked right now". An older senpi ignores the lists.
      stalled,
      silent,
    })
  }

  const emitter: ResumptionChannelEmitter = {
    // Coalesce bursts of store mutations into the one queued refresh: while a refresh is queued
    // but has not started, its snapshot will list the current state when it runs, so later calls
    // only await that same chain tail. The flag clears the moment a refresh starts building its
    // snapshot, so a mutation arriving mid-snapshot schedules exactly one trailing refresh that
    // observes it. Session start and shutdown stay unconditional and keep their chain order.
    emitIfChanged: () => {
      if (refreshQueued) return pending
      refreshQueued = true
      return enqueue(async () => {
        refreshQueued = false
        if (!active) return
        const report = await snapshot()
        if (keyOf(report) === lastPublished) return
        publish(report)
      })
    },
    emitSessionStart: () => {
      active = true
      return enqueue(async () => publish(await snapshot()))
    },
    emitShutdown: () => {
      active = false
      return enqueue(() => {
        cancelSilenceCheck()
        publish(NOTHING_LIVE)
      })
    },
  }
  return emitter
}
