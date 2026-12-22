import type { OmoTaskSettings } from "@oh-my-opencode/omo-config-core"
import {
  isOwnedTeamMemberTask,
  type ListScope,
  type ListedTask,
  type StateDirConfig,
  type TaskRecord,
} from "@oh-my-opencode/senpi-task"

import type { ComponentLogger, SenpiExtensionAPI } from "../../extension/types"
import { isTerminal, taskStatusDescription } from "./status-row-format"

export const RESUMPTION_CHANNEL_STATE_EVENT = "wake_source_state"
const RESUMPTION_CHANNEL_SOURCE = "senpi-task"

type ResumptionChannel = {
  readonly id: string
  readonly description: string
  readonly startedAtMs: number
  readonly nickname?: string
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
}

export function createResumptionChannelEmitter(deps: ResumptionChannelEmitterDeps): ResumptionChannelEmitter {
  const resolveOwnedTeamMember = deps.isOwnedTeamMember ?? isOwnedTeamMemberTask
  let active = false
  let lastIds = ""
  let pending = Promise.resolve()
  let refreshQueued = false

  function enqueue(operation: () => Promise<void> | void): Promise<void> {
    pending = pending.then(operation, operation)
    return pending
  }

  async function snapshot(): Promise<readonly ResumptionChannel[]> {
    const sessionId = deps.sessionId()
    if (sessionId === undefined) return []
    const channels: ResumptionChannel[] = []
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
      channels.push({
        id: record.task_id,
        description: taskStatusDescription(record),
        startedAtMs: Date.parse(record.created_at),
        ...(record.nickname === undefined ? {} : { nickname: record.nickname }),
      })
    }
    return channels
  }

  // senpi reads `items` (WakeSourceStateItem: id, description, startedAtMs); `channels` stays for
  // existing readers. A change is a change of WHICH children are live, not only how many.
  const idsOf = (channels: readonly ResumptionChannel[]) => channels.map((channel) => channel.id).join("\u0000")

  function publish(channels: readonly ResumptionChannel[]): void {
    lastIds = idsOf(channels)
    deps.pi.events?.emit(RESUMPTION_CHANNEL_STATE_EVENT, {
      source: RESUMPTION_CHANNEL_SOURCE,
      // senpi#3864: children's work keeps the parent's lifecycle off "done" until it is delivered.
      kind: "children",
      activeCount: channels.length,
      items: channels,
      channels,
    })
  }

  return {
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
        const channels = await snapshot()
        if (idsOf(channels) === lastIds) return
        publish(channels)
      })
    },
    emitSessionStart: () => {
      active = true
      return enqueue(async () => publish(await snapshot()))
    },
    emitShutdown: () => {
      active = false
      return enqueue(() => publish([]))
    },
  }
}
