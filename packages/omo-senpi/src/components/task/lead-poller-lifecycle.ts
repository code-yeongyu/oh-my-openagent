import {
  createLeadPoller,
  readMemberTaskMap,
  type ActiveTeamSummary,
  type DefaultTeamRunIdResolution,
  type LeadDeliveryJournal,
  type LeadInjectionSink,
  type LeadPoller,
  type LeadPollerDeps,
  type ParentState,
  type PersistedTaskEvent,
  type TeamCoreConfig,
} from "@oh-my-opencode/senpi-task"

import { IdleInjectionRetiredError, type IdleInjectionCoordinator } from "../../extension/idle-injection-coordinator"
import type { ComponentLogger, SenpiExtensionAPI } from "../../extension/types"
import type { TaskRuntimeContext } from "./runtime-context"

export type LeadPollerPort = Pick<LeadPoller, "pollOnce" | "shutdown">
export type LeadPollerFactoryInput = LeadPollerDeps

export type LeadPollerLifecycleDeps = {
  readonly listTeams: () => Promise<readonly ActiveTeamSummary[]>
  readonly runtime: Pick<TaskRuntimeContext, "sessionId" | "sessionFile" | "parentState">
  readonly config: TeamCoreConfig
  readonly runtimeDir: (teamRunId: string) => string
  readonly deliveryJournal?: LeadDeliveryJournal
  readonly appendTaskEvent: (taskId: string, event: PersistedTaskEvent) => void
  readonly pi: Pick<SenpiExtensionAPI, "sendMessage">
  readonly logger: ComponentLogger
  readonly coordinator?: Pick<IdleInjectionCoordinator, "enqueue" | "scheduleFlush" | "flushSoon">
  readonly createPoller?: (input: LeadPollerFactoryInput) => LeadPollerPort
  readonly readMemberTaskMap?: (runtimeDir: string) => Promise<Readonly<Record<string, string>>>
  readonly scheduleInterval?: (tick: () => void, intervalMs: number) => () => void
}

export type LeadPollerLifecycle = {
  tick(): Promise<void>
  resolveLeadPoller(teamRunId: string): LeadPollerPort | undefined
  resolveTeamRunId(
    explicit?: string,
  ): Promise<{ readonly ok: true; readonly teamRunId: string } | { readonly ok: false; readonly reason: string }>
  resolveDefaultTeamRunId(): Promise<DefaultTeamRunIdResolution>
  kick(): void
  shutdown(): void
}

type OwnedTeams = {
  readonly owned: readonly ActiveTeamSummary[]
  /** `kick()` calls seen when this registry read began: a later one may name a team the read missed. */
  readonly kicks: number
}

type OwnedPoller = {
  readonly ownerSessionId: string
  readonly poller: LeadPollerPort
}

const POLL_INTERVAL_MS = 1_000

export function createLeadPollerLifecycle(deps: LeadPollerLifecycleDeps): LeadPollerLifecycle {
  const pollers = new Map<string, OwnedPoller>()
  const createPoller = deps.createPoller ?? createLeadPoller
  const readMap = deps.readMemberTaskMap ?? readMemberTaskMap
  let stopped = false
  let syncInFlight: Promise<OwnedTeams> | undefined
  let tickInFlight: Promise<void> | undefined
  let runtimeUnavailable = false
  let kicks = 0

  const synchronize = (): Promise<OwnedTeams> => {
    if (syncInFlight !== undefined) return syncInFlight
    const pending = synchronizeOwnedPollers().finally(() => {
      syncInFlight = undefined
    })
    syncInFlight = pending
    return pending
  }

  const synchronizeOwnedPollers = async (): Promise<OwnedTeams> => {
    const kicksAtStart = kicks
    if (stopped) return { owned: [], kicks: kicksAtStart }
    const sessionId = deps.runtime.sessionId()
    const teams = await deps.listTeams()
    const owned = sessionId === undefined ? [] : teams.filter((team) => team.leadSessionId === sessionId)
    const ownedIds = new Set(owned.map((team) => team.teamRunId))

    for (const [teamRunId, entry] of pollers) {
      if (entry.ownerSessionId === sessionId && ownedIds.has(teamRunId)) continue
      entry.poller.shutdown()
      pollers.delete(teamRunId)
      deps.deliveryJournal?.dropTeam(teamRunId)
    }

    const answer = { owned, kicks: kicksAtStart }
    if (sessionId === undefined || deps.runtime.sessionFile() === undefined) return answer
    for (const team of owned) {
      if (pollers.has(team.teamRunId)) continue
      const memberTaskMap = await readMap(deps.runtimeDir(team.teamRunId))
      if (stopped || deps.runtime.sessionId() !== sessionId || deps.runtime.sessionFile() === undefined) break
      const poller = createPoller({
        teamRunId: team.teamRunId,
        config: deps.config,
        coordinator: createInjectionSink(deps, team.teamRunId),
        ...(deps.deliveryJournal !== undefined ? { deliveryJournal: deps.deliveryJournal } : {}),
        appendEvent: deps.appendTaskEvent,
        eventTaskId: (message) => memberTaskMap[message.from],
        leadSessionFile: () => deps.runtime.sessionFile(),
      })
      pollers.set(team.teamRunId, { ownerSessionId: sessionId, poller })
    }
    return answer
  }

  const tick = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (deps.runtime.sessionFile() === undefined) return Promise.resolve()
    if (tickInFlight !== undefined) return tickInFlight
    const pending = (async () => {
      let answer: OwnedTeams
      try {
        answer = await synchronize()
      } catch (error) {
        if (!isRuntimeAccessError(error)) throw error
        if (!runtimeUnavailable) {
          runtimeUnavailable = true
          deps.logger.warn("omo-senpi lead poller runtime unavailable", {
            error: error instanceof Error ? error.message : String(error),
          })
        }
        return
      }
      const { owned } = answer
      // Only this session's own tool calls can create an owned team, so with none the 1 Hz
      // poll stands down (zero registry reads while idle) until kick() re-arms it. A kick since
      // this read began may be for a team it could not see yet, so the poll goes on (#17916).
      if (owned.length === 0 && answer.kicks === kicks) {
        standby = true
        disarmInterval()
      } else {
        standby = false
        armInterval()
      }
      if (runtimeUnavailable) {
        runtimeUnavailable = false
        deps.logger.info("omo-senpi lead poller runtime recovered")
      }
      if (deps.runtime.sessionFile() === undefined) return
      if (isTransition(deps.runtime.parentState())) return
      for (const team of owned) {
        const poller = resolveLeadPoller(team.teamRunId)
        if (poller !== undefined) await poller.pollOnce()
      }
    })().finally(() => {
      tickInFlight = undefined
    })
    tickInFlight = pending
    return pending
  }

  const resolveLeadPoller = (teamRunId: string): LeadPollerPort | undefined => {
    if (stopped || deps.runtime.sessionFile() === undefined || isTransition(deps.runtime.parentState()))
      return undefined
    const entry = pollers.get(teamRunId)
    if (entry === undefined || entry.ownerSessionId !== deps.runtime.sessionId()) return undefined
    return entry.poller
  }

  const resolveTeamRunId = async (
    explicit?: string,
  ): Promise<{ readonly ok: true; readonly teamRunId: string } | { readonly ok: false; readonly reason: string }> => {
    const { owned } = await synchronize()
    if (explicit !== undefined) {
      return owned.some((team) => team.teamRunId === explicit)
        ? { ok: true, teamRunId: explicit }
        : { ok: false, reason: `Team ${explicit} is not owned by the current session.` }
    }
    const onlyTeam = owned[0]
    if (owned.length === 1 && onlyTeam !== undefined) return { ok: true, teamRunId: onlyTeam.teamRunId }
    if (owned.length === 0) return { ok: false, reason: "No active team is owned by the current session." }
    return { ok: false, reason: multipleOwnedReason(owned) }
  }

  const resolveDefaultTeamRunId = async (): Promise<DefaultTeamRunIdResolution> => {
    const { owned } = await synchronize()
    const onlyTeam = owned[0]
    if (owned.length === 1 && onlyTeam !== undefined) return { kind: "resolved", teamRunId: onlyTeam.teamRunId }
    if (owned.length === 0) return { kind: "none" }
    return { kind: "ambiguous", reason: multipleOwnedReason(owned) }
  }

  let intervalDisposer: (() => void) | undefined
  let standby = false
  const armInterval = (): void => {
    if (stopped || intervalDisposer !== undefined) return
    intervalDisposer = (deps.scheduleInterval ?? scheduleInterval)(() => {
      void tick().catch((error: unknown) => {
        deps.logger.warn("omo-senpi lead poller tick failed", {
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }, POLL_INTERVAL_MS)
  }
  const disarmInterval = (): void => {
    intervalDisposer?.()
    intervalDisposer = undefined
  }
  const kick = (): void => {
    if (stopped) return
    kicks += 1
    if (!standby) return
    standby = false
    armInterval()
    void tick().catch((error: unknown) => {
      deps.logger.warn("omo-senpi lead poller kick failed", {
        error: error instanceof Error ? error.message : String(error),
      })
    })
  }
  armInterval()

  return {
    tick,
    resolveLeadPoller,
    resolveTeamRunId,
    resolveDefaultTeamRunId,
    kick,
    shutdown() {
      if (stopped) return
      stopped = true
      disarmInterval()
      for (const entry of pollers.values()) entry.poller.shutdown()
      pollers.clear()
    },
  }

  function createInjectionSink(input: LeadPollerLifecycleDeps, teamRunId: string): LeadInjectionSink {
    return {
      enqueue(injection) {
        if (input.coordinator === undefined) {
          input.pi.sendMessage(
            {
              customType: "senpi-task:team-message",
              content: injection.content,
              display: false,
              details: { runRef: { kind: "team", id: teamRunId } },
            },
            { triggerTurn: true, deliverAs: "steer" },
          )
          injection.onFlushed?.()
          return
        }
        // Refused (coordinator retired with the session): throw so the lead poller releases its
        // durable delivery reservation and redelivers the message after the reload, instead of
        // leaving it reserved-but-never-flushed.
        const accepted = input.coordinator.enqueue({
          ...injection,
          runRef: { kind: "team", id: teamRunId },
          customType: "senpi-task:team-message",
          display: false,
        })
        if (accepted === false) throw new IdleInjectionRetiredError()
        const parentState = input.runtime.parentState()
        switch (parentState.kind) {
          case "streaming":
            input.coordinator.scheduleFlush()
            return
          case "idle":
            input.coordinator.flushSoon()
            return
          case "compacting":
          case "session_switching":
          case "session_shutdown":
            return
          default:
            return assertNever(parentState)
        }
      },
    }
  }
}

function multipleOwnedReason(owned: readonly ActiveTeamSummary[]): string {
  const listed = owned.map((team) => `${team.teamRunId} ('${team.teamName}')`).join(", ")
  return `Multiple teams are owned by the current session: ${listed}. Pass team_run_id.`
}

function isTransition(state: ParentState): boolean {
  switch (state.kind) {
    case "idle":
    case "streaming":
      return false
    case "compacting":
    case "session_switching":
    case "session_shutdown":
      return true
    default:
      return assertNever(state)
  }
}

function scheduleInterval(tick: () => void, intervalMs: number): () => void {
  const timer = setInterval(tick, intervalMs)
  timer.unref?.()
  return () => clearInterval(timer)
}

function isRuntimeAccessError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM")
}

function assertNever(value: never): never {
  throw new TypeError(`Unexpected parent state: ${String(value)}`)
}
