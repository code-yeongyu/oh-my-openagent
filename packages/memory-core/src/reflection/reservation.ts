import { randomUUID } from "node:crypto"
import { join } from "node:path"

import { mkdir, readFile, stat } from "../fs/resilient"
import type { MemoryIdentity } from "../identity"
import type { TranscriptJournal } from "../journal"
import { createLockRecord, reflectionSchedulerLockPath, withLock } from "../locks"
import {
  completeTransition,
  evaluateTransitions,
  promoteTransition,
  reserveTransition,
  type CapturedConversation,
  type JournalSnapshot,
  type ReflectionEvent,
  type ReflectionOutcome,
  type ReflectionRequest,
  type ReservationState,
  type ReservedRun,
  type TriggerConfig,
} from "./machine"
import {
  gateReflectionRequest,
  isAutomaticReflectionRequest,
  markReflectionProbe,
  type ReflectionFailureSignal,
  type ReflectionParkState,
} from "./park"
import { PARK_FILENAME, ReflectionParkFile, type ReflectionParkTransition } from "./park-file"
import {
  currentLauncherIdentity,
  moveReservationFileAside,
  readJsonOptional,
  readRun,
  sweepReservationTemporaries,
  writeJsonAtomic,
  writeOptionalRun,
  type ReflectionLauncherIdentity,
} from "./reservation-files"

import { recordReflectionRunIdMark, reflectionRunNumber } from "./run-id-high-water"

export type { ReflectionLauncherIdentity } from "./reservation-files"

export interface ReflectionReservationStoreOptions {
  readonly identity: MemoryIdentity
  readonly config: TriggerConfig
  readonly getJournal: (conversationId: string) => Promise<TranscriptJournal>
  readonly createRunId?: () => string | Promise<string>
  readonly now?: () => Date
  readonly launcherIdentity?: () => Promise<ReflectionLauncherIdentity>
}

export type ReservationResult =
  | { readonly status: "active" | "pending"; readonly run: ReservedRun }
  | { readonly status: "parked"; readonly park: ReflectionParkState; readonly nextProbeAt: string }

export interface ReflectionReservationLockOptions {
  readonly waitTimeoutMs?: number
}

export interface ReflectionCompletionOptions extends ReflectionReservationLockOptions {
  readonly failure?: ReflectionFailureSignal
  readonly allEntriesDropped?: boolean
  /** A declined launch clears its active reservation, leaving pending work for a healthy launcher. */
  readonly deferPending?: true
}

export interface CompletionResult {
  readonly outcome: ReflectionOutcome
  readonly launch?: ReservedRun
  readonly park: ReflectionParkTransition
}

export interface DreamBudgetMiss {
  readonly systemTree: string
  readonly totalTokens: number
  readonly targetTokens: number
  readonly files: readonly { readonly path: string; readonly tokens: number }[]
}

export function isDreamBudgetMiss(value: unknown): value is DreamBudgetMiss {
  if (!value || typeof value !== "object") return false
  const miss = value as Partial<DreamBudgetMiss>
  return (
    typeof miss.systemTree === "string" &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(miss.systemTree) &&
    Number.isSafeInteger(miss.totalTokens) &&
    Number.isSafeInteger(miss.targetTokens) &&
    Array.isArray(miss.files) &&
    miss.files.length <= 3 &&
    miss.files.every((file) => typeof file?.path === "string" && Number.isSafeInteger(file.tokens))
  )
}

export async function readDreamState(runtime: string) {
  let value: unknown
  try {
    value = await readJsonOptional(join(runtime, "dream", "state.json"))
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error
  }
  const state = value as { last_dream_at?: unknown; lastPressureMissTree?: unknown } | null
  const time = typeof state?.last_dream_at === "string" ? Date.parse(state.last_dream_at) : NaN
  return {
    lastDreamAtMs: Number.isFinite(time) ? time : null,
    lastPressureMissTree: typeof state?.lastPressureMissTree === "string" ? state.lastPressureMissTree : undefined,
  }
}

const RESERVATION_FILES = ["active.lock", "pending.json", PARK_FILENAME] as const

export class ReflectionReservationStore {
  private readonly activePath: string
  private readonly pendingPath: string
  private readonly parkFile: ReflectionParkFile
  private readonly schedulerLockPath: string
  private readonly createRunId: () => string | Promise<string>
  private readonly now: () => Date
  private readonly launcherIdentity: () => Promise<ReflectionLauncherIdentity>

  constructor(private readonly options: ReflectionReservationStoreOptions) {
    this.activePath = join(options.identity.paths.reflection, "active.lock")
    this.pendingPath = join(options.identity.paths.reflection, "pending.json")
    this.schedulerLockPath = reflectionSchedulerLockPath(options.identity.paths.locks)
    this.createRunId = options.createRunId ?? randomUUID
    this.now = options.now ?? (() => new Date())
    this.parkFile = new ReflectionParkFile(options.identity.paths.reflection, this.now)
    this.launcherIdentity = options.launcherIdentity ?? currentLauncherIdentity
  }

  async evaluate(conversationId: string, event: ReflectionEvent): Promise<ReservationResult | null> {
    const journal = await this.options.getJournal(conversationId)
    if (event.kind === "compaction_accepted") {
      await journal.setPendingCompaction(true)
      return null
    }

    const evaluated = evaluateTransitions(
      {
        now: this.now().toISOString(),
        journal: { conversationId, state: await journal.getState(), snapshot: null },
        reservation: await this.readState(),
        config: this.options.config,
      },
      event,
    )
    if (evaluated.action.kind === "none") return null

    // A parked identity is refused before any snapshot is captured; tryReserve re-checks under the lock.
    const park = await this.parkFile.read()
    const gate = gateReflectionRequest(park, evaluated.action.request, this.now().toISOString())
    if (gate.kind === "parked") return { status: "parked", park, nextProbeAt: gate.nextProbeAt }

    const snapshots: CapturedConversation[] = []
    for (const id of evaluated.action.request.conversationIds) {
      const captured = await (await this.options.getJournal(id)).captureReflectionSnapshot()
      if (captured) snapshots.push({ conversationId: id, snapshot: captured })
    }
    return this.tryReserve({ ...evaluated.action.request, snapshots })
  }

  async tryReserve(request: ReflectionRequest, signal?: AbortSignal): Promise<ReservationResult> {
    // Minting happens INSIDE the scheduler lock: a disk-scoped factory derives the next id from
    // persisted state, so two processes reserving concurrently must not observe the same state.
    return this.locked(
      undefined,
      async () => {
        signal?.throwIfAborted()
        const now = this.now().toISOString()
        const park = await this.parkFile.read()
        const gate = gateReflectionRequest(park, request, now)
        if (gate.kind === "parked") return { status: "parked", park, nextProbeAt: gate.nextProbeAt }
        const runId = await this.createRunId()
        signal?.throwIfAborted()
        const current = await this.readStateUnlocked()
        signal?.throwIfAborted()
        const transition = reserveTransition(current, request, runId)
        const state =
          transition.result === "active"
            ? { ...transition.state, active: await this.withLaunchOwner(transition.state.active) }
            : transition.state
        signal?.throwIfAborted()
        if (gate.kind === "probe" && transition.result === "active")
          await this.parkFile.write(markReflectionProbe(park, now))
        await this.writeStateUnlocked(state)
        const run = transition.result === "active" ? state.active : state.pending
        if (!run) throw new Error("Reservation transition did not produce a run")
        return { status: transition.result, run }
      },
      signal,
    )
  }

  /** No worker took ownership. Leave the journal and pending request for a healthy launcher. */
  async releaseFailedLaunch(run: ReservedRun): Promise<void> {
    await this.locked(run.runId, async () => {
      const active = await readRun(this.activePath)
      // A late rejection may refer to a prior generation of the same legacy run ID.
      if (
        active?.runId === run.runId &&
        active.reservedAt === run.reservedAt &&
        active.launcherPid === run.launcherPid &&
        active.launcherHostname === run.launcherHostname &&
        active.launcherMachineId === run.launcherMachineId &&
        active.launcherProcessStart === run.launcherProcessStart
      ) {
        await writeOptionalRun(this.activePath, undefined)
      }
    })
  }

  async complete(
    runId: string,
    outcome: ReflectionOutcome,
    options?: ReflectionCompletionOptions,
  ): Promise<CompletionResult> {
    return this.locked(
      runId,
      async () => {
        const current = await this.readStateUnlocked()
        if (options?.deferPending === true) {
          if (current.active?.runId !== runId) throw new Error(`Reflection run is not active: ${runId}`)
          const state = await this.parkFile.read()
          await writeOptionalRun(this.activePath, undefined)
          return { outcome, park: { state, parked: state.parkedAt !== undefined, justParked: false } }
        }
        const conversationIds = new Set([
          ...(current.active?.request.conversationIds ?? []),
          ...(current.pending?.request.conversationIds ?? []),
        ])
        const journals = new Map<string, TranscriptJournal>()
        const snapshots = new Map<string, JournalSnapshot>()
        for (const conversationId of conversationIds) {
          const journal = await this.options.getJournal(conversationId)
          journals.set(conversationId, journal)
          snapshots.set(conversationId, {
            conversationId,
            state: await journal.getState(),
            snapshot: null,
          })
        }

        const transition = completeTransition(current, runId, outcome, snapshots, this.options.config)
        const succeeded = outcome === "merged" || outcome === "no_changes"
        if (!succeeded && current.active?.request.trigger !== "manual" && current.active?.request.trigger !== "dream") {
          for (const id of current.active?.request.conversationIds ?? [])
            await journals.get(id)?.recordReflectionFailure()
        }
        for (const captured of transition.finalize) {
          const journal = journals.get(captured.conversationId)
          if (journal) await journal.finalizeReflection(captured.snapshot, true)
        }
        for (const conversationId of transition.clearPendingCompaction) {
          const journal = journals.get(conversationId)
          if (journal) await journal.setPendingCompaction(false)
        }
        if (succeeded && current.active?.request.trigger === "dream") {
          await this.recordDream(runId, current.active.request.origin)
        }
        const park = await this.parkFile.transition(current.active, runId, outcome, options)
        const launch =
          park.parked && transition.launch !== undefined && isAutomaticReflectionRequest(transition.launch.request)
            ? undefined
            : transition.launch
        const promoted = launch === undefined ? undefined : await this.withLaunchOwner(launch)
        const nextState =
          promoted === undefined
            ? { ...transition.state, active: undefined }
            : { ...transition.state, active: promoted }
        await this.writeStateUnlocked(nextState)
        return {
          outcome,
          ...(promoted === undefined ? {} : { launch: promoted }),
          park,
        }
      },
      undefined,
      options,
    )
  }

  /**
   * Promotes a lone `pending.json` (no `active.lock`) under THIS process as launcher. Only a release
   * without promotion leaves that state (DESIGN.r2 4.1b); session reconcile calls this first.
   */
  async promotePending(lockOptions?: ReflectionReservationLockOptions): Promise<ReservedRun | undefined> {
    return this.locked(
      undefined,
      async () => {
        const current = await this.readStateUnlocked()
        if (current.active !== undefined || current.pending === undefined) return undefined
        const snapshots = new Map<string, JournalSnapshot>()
        for (const conversationId of current.pending.request.conversationIds) {
          const journal = await this.options.getJournal(conversationId)
          snapshots.set(conversationId, { conversationId, state: await journal.getState(), snapshot: null })
        }
        const transition = promoteTransition(current, snapshots, this.options.config)
        // The same park gate tryReserve applies (DESIGN.r3 c.17): a parked identity drops an automatic run.
        const now = this.now().toISOString()
        const park = await this.parkFile.read()
        const gate =
          transition.launch === undefined ? undefined : gateReflectionRequest(park, transition.launch.request, now)
        if (gate?.kind === "parked") {
          await this.writeStateUnlocked({})
          return undefined
        }
        if (gate?.kind === "probe") await this.parkFile.write(markReflectionProbe(park, now))
        const promoted = await this.withLaunchOwner(transition.launch)
        await this.writeStateUnlocked(
          promoted === undefined ? transition.state : { ...transition.state, active: promoted },
        )
        return promoted
      },
      undefined,
      lockOptions,
    )
  }

  /**
   * Moves `pending.json` aside as `pending.json.stale-<time>` (bytes unchanged) when `isStale` decides the queued
   * run must never launch late (#15917): nothing promotes it afterwards, and its run id stays minted. `isStale`
   * sees the state and when `pending.json` was last written, under the scheduler lock. Returns the run set aside.
   */
  async setAsidePending(
    isStale: (state: ReservationState, pendingWrittenAt: number | undefined) => Promise<boolean>,
    lockOptions?: ReflectionReservationLockOptions,
  ): Promise<ReservedRun | undefined> {
    return this.locked(
      undefined,
      async () => {
        const state = await this.readStateUnlocked()
        if (state.pending === undefined) return undefined
        const writtenAt = await stat(this.pendingPath).then(
          (status) => status.mtimeMs,
          () => undefined,
        )
        if (!(await isStale(state, writtenAt))) return undefined
        const reflectionDir = this.options.identity.paths.reflection
        const runNumber = reflectionRunNumber(state.pending.runId)
        if (runNumber > 0) await recordReflectionRunIdMark(reflectionDir, runNumber)
        const bytes = await readFile(this.pendingPath, "utf8")
        const moved = await moveReservationFileAside(reflectionDir, "pending.json", "stale", bytes, this.now())
        return moved === undefined ? undefined : state.pending
      },
      undefined,
      lockOptions,
    )
  }

  async readState(lockOptions?: ReflectionReservationLockOptions): Promise<ReservationState> {
    return this.locked(undefined, () => this.readStateUnlocked(), undefined, lockOptions)
  }

  async readPark(lockOptions?: ReflectionReservationLockOptions): Promise<ReflectionParkState> {
    return this.locked(undefined, () => this.parkFile.read(), undefined, lockOptions)
  }

  // The ledger is checkpointed before completion. Only the active run may publish its result.
  private async recordDream(runId: string, origin: ReflectionRequest["origin"]): Promise<void> {
    const paths = this.options.identity.paths
    const ledger = (await readJsonOptional(join(paths.reflection, "runs", runId, "ledger.json"))) as {
      runId?: unknown
      finalizeReason?: unknown
      budgetMiss?: unknown
    } | null
    const miss = ledger?.runId === runId && ledger.finalizeReason === "budget_not_met" ? ledger.budgetMiss : undefined
    if (miss !== undefined) {
      if (!isDreamBudgetMiss(miss)) throw new Error("Invalid dream budget miss")
      await writeJsonAtomic(join(paths.notices, "dream-budget", "pending", `${miss.systemTree}.json`), miss)
    }
    const lastPressureMissTree =
      origin === "pressure" ? miss?.systemTree : (await readDreamState(paths.runtime)).lastPressureMissTree
    await writeJsonAtomic(join(paths.runtime, "dream", "state.json"), {
      last_dream_at: this.now().toISOString(),
      lastRunId: runId,
      lastPressureMissTree,
    })
  }

  private async withLaunchOwner(run: ReservedRun | undefined): Promise<ReservedRun | undefined> {
    if (run === undefined) return undefined
    const launcher = await this.launcherIdentity()
    return {
      ...run,
      reservedAt: this.now().toISOString(),
      launcherPid: launcher.pid,
      ...(launcher.machineId === null ? {} : { launcherMachineId: launcher.machineId }),
      launcherHostname: launcher.hostname,
      launcherProcessStart: launcher.processStart,
    }
  }

  private async locked<T>(
    runId: string | undefined,
    task: () => Promise<T>,
    signal?: AbortSignal,
    lockOptions?: ReflectionReservationLockOptions,
  ): Promise<T> {
    signal?.throwIfAborted()
    const record = await createLockRecord("reflection-scheduler", runId ? { runId } : {})
    signal?.throwIfAborted()
    return withLock(this.schedulerLockPath, record, task, {
      waitTimeoutMs: lockOptions?.waitTimeoutMs ?? 5_000,
      signal,
    })
  }

  private async readStateUnlocked(): Promise<ReservationState> {
    // The scheduler lock excludes every reservation/dream-state writer, so even fresh
    // temporaries here belong to an interrupted operation, not another live write.
    await sweepReservationTemporaries(this.options.identity.paths.reflection, RESERVATION_FILES)
    await sweepReservationTemporaries(join(this.options.identity.paths.runtime, "dream"), ["state.json"])
    const active = await readRun(this.activePath)
    const pending = await readRun(this.pendingPath)
    return {
      ...(active === null ? {} : { active }),
      ...(pending === null || pending.runId === active?.runId ? {} : { pending }),
    }
  }

  private async writeStateUnlocked(state: ReservationState): Promise<void> {
    await mkdir(this.options.identity.paths.reflection, { recursive: true, mode: 0o700 })
    await writeOptionalRun(this.activePath, state.active)
    await writeOptionalRun(this.pendingPath, state.pending)
  }
}
