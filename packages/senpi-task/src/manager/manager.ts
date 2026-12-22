import { createHash } from "node:crypto"
import { mkdirSync } from "node:fs"
import { join } from "node:path"

import { log } from "@oh-my-opencode/utils"

import type { DagTaskOwner, DagTaskOwnerKey, DagTaskOwnerScope, OwnedStartResult } from "../dag/owner"
import {
  endFallbackHandoff,
  forgetClosedChild,
  handOffToNextRung,
  isFallbackHandoff,
} from "../lifecycle/fallback-handoff"
import {
  describeExhaustedChain,
  isChainWalkable,
  MODEL_CHAIN_EXHAUSTED,
  refusalOf,
  withRefusal,
} from "./model-refusals"
import { registerLifecycleReattachPorts, type ReattachResult, type RespawnResult } from "../lifecycle/port"
import { RunnerError } from "../runners/in-process/runner-error"
import { RpcProcessRunner } from "../runners/rpc-process"
import type { RpcChildHandle, RpcRunnerSpec } from "../runners/types"
import { createTaskRecord, fenceRun, isSpawnSpecV1, nextRunEpoch, parseTaskId, syncTaskIdFloor } from "../state"
import { TaskIdSpaceExhaustedError } from "../state/id"
import { stopOwnerKey } from "../state/run-fence"
import type { AwaitingInputReason, LiveRunStats, ResolvedModelRecord, TaskRecord, TaskRunStats } from "../state"
import { createSelfResumedListeners, reopenSelfResumedTurn, type SelfResumedTurnPorts } from "./self-resumed-turn"
import { ownedClaims, ownedStartResult } from "./owned-claims"
import { ContinuedRuns } from "./continued-run"
import { createSteeringEngine, redispatchNotFound, resolveSendTarget } from "../steering"
import type {
  CancelOptions,
  CancelOutcome,
  DestructionPort,
  InterruptOptions,
  InterruptOutcome,
  RedispatchOutcome,
  SendInput,
  SendOutcome,
  SteeringEngine,
  SteeringPort,
} from "../steering"
import {
  discardManagedHandle,
  releaseOnDispose,
  releaseSupersededHandle,
  type ManagedChildHandle,
  type ManagedChildListener,
} from "./child-handle"
import { TaskConcurrency } from "./concurrency"
import { failOwnedRun, launchRunOf, ownsRun, type LaunchRun } from "./launch-fence"
import { runtimeFallbackCandidates } from "./credential-failure"
import {
  createUsageLimitMemory,
  LIMIT_PROBE_TIMEOUT_MS,
  routeAroundSpentLimits,
  type UsageLimitMemory,
} from "./usage-limit-memory"
import { boundedProbeOutcome, recordProbeStartFailure, recordRunLimit } from "./usage-limit-probe"
import { prepareLimitRevival } from "./usage-limit-revival"
import { createProbeRequestSignal } from "../runners/probe-request"
import { chainWithoutRefusingProvider, startCredentialsRefusal } from "./start-credentials-refusal"
import { createWorkpoolAdmission } from "./workpool-admission"
import { withResidentStart } from "./resident-start"
import { createWorkpoolEngine, type WorkpoolEngine } from "../workpool/engine"
import { createWorkpoolWorkerTool } from "../tools/workpool"
import { admitSpill } from "./spill-admission"
import { decideDepthPolicy } from "./depth-policy"
import { onceOnly } from "./once-only"
import { ResidencySignal } from "./residency-signal"
import { resolveExecutionMode, type ExecutionMode } from "./execution-mode"
import { toContinueResult } from "./continue-result"
import { planWithWarmBarrel } from "./plan-warm"
import {
  childIdentityOf,
  hasChildIdentity,
  type ChildIdentity,
  buildManagedSpec,
  buildRecordInput,
  buildSpawnSpecV1,
  inSession,
  isTerminalRecord,
  memberKernelToolRefusal,
  nowIso,
  promotedBackgroundMode,
  recordSpawnedChildSession,
  recordSpawnedPid,
  recordSpawnedRunner,
  nextRungManagedSpec,
  reserveTaskNickname,
} from "./manager-helpers"
import { createIsolationWiring, type IsolationWiring } from "./isolation-wiring"
import type { IsolationPreparation } from "../isolation"
import { createOutcomeTracker, type OutcomeTracker } from "./manager-outcome"
import { claimTaskRecord, TaskRecordCollisionError } from "../store"
import { withTaskRecordLockAsync } from "../store/record-lock"
import { reattachManagedTask } from "./manager-reattach"
import { TASK_AWAITING_INPUT_EVENT } from "./host-turn-resumed"
import { PendingStops } from "./pending-stops"
import {
  createTaskRunPause,
  type TaskPauseMethods,
  type ResumeTaskRequest,
  type HeldTaskInput,
  type LostResumeRequest,
} from "./run-pause"
import { createHeldSend } from "./held-send"
import { admitRespawn } from "./respawn-admission"
import { restorePausedChild } from "./paused-restore"
import { ownerProcessViewFor } from "../lifecycle/owner-process"
import { defaultSignaller } from "../lifecycle/context"
import { defaultTeardownStepDeadline } from "../lifecycle/teardown-budget"
import { cancelBehindRefusedStop, RefusedStops } from "./refused-stops"
import { explicitSendChecks } from "./explicit-send"
import { REDISPATCH_HOLDER_WAIT_MS, redispatchLockPath, redispatchRefusal } from "./redispatch-guard"
import type { ChildCreationPort, RunPauseOwner } from "../pause/ports"
import { createStagedChildCreation } from "./staged-creation"
import { AdmissionBarrier, type ResumeCredential } from "../pause/admission-barrier"
import { createStartAdmissions } from "./start-admission"
import { HeldAdmissions, type HeldAdmissionResult } from "./held-admissions"
import type { PauseParticipant } from "../pause/registry"
import { launchTask, type LaunchContext, type LaunchOutcome } from "./launch-task"
import { respawnWithWorkpool } from "./workpool-respawn"
import { namesForStore, type NameRegistry } from "./names"
import { newestSessionPath } from "../lifecycle/session-path"
import { withDroppedSteeringNotice } from "../state/queued-steering"
import { TaskSequence } from "./task-sequence"
import { createNicknameAllocator } from "./nickname-allocation"
import { resolveAgentHome } from "../agent-home"
import { createRunStatsTracker, type RunStatsTracker } from "../run-stats"
import { subscribeChildFacts } from "./child-facts"
import { stampSpawnEffectiveModel } from "./observed-model"
import type {
  ContinueResult,
  ForgetOptions,
  ListScope,
  ListedTask,
  ManagedRunner,
  ManagedStartSpec,
  ManagerStartSpec,
  ResolvedChildPlan,
  StartResult,
  TaskManager,
  TaskManagerOptions,
} from "./types"
import { describeStartFailure } from "./start-failure"
import { settledWithin } from "./settled-within"
import { persistSpawnRefusal, spawnFailureMessage } from "./spawn-failure"
import { failStrandedHandoff, type StrandedHandoffFailure } from "./fail-stranded-handoff"
import { taskRoute } from "./task-route"

type PreparedIsolation = Extract<IsolationPreparation, { readonly ok: true }>

type LiveTask = {
  readonly handle: ManagedChildHandle
  readonly model: string
  readonly unsubscribe: () => void
  readonly managedSpec?: ManagedStartSpec
  readonly runner?: ManagedRunner
}

type TaskWaiter = {
  readonly resolve: (record: TaskRecord) => void
  readonly reject: (reason: unknown) => void
  readonly cleanup: () => void
}

type RpcRespawnRunner = {
  start(spec: RpcRunnerSpec): Promise<RpcChildHandle>
  settleTeardowns?(): Promise<void>
}

type TaskManagerImplOptions = TaskManagerOptions & {
  readonly rpcRespawnRunner?: RpcRespawnRunner
  readonly usageLimits?: UsageLimitMemory
}

type ReattachingTaskManager = TaskManager &
  TaskPauseMethods & {
    readonly workpools: WorkpoolEngine
    respawn(
      record: TaskRecord,
      resumeSessionPath?: string,
      credential?: ResumeCredential,
      options?: { readonly paused?: boolean },
    ): Promise<RespawnResult>
    redispatchTask: NonNullable<TaskManager["redispatchTask"]>
    reattach(
      record: TaskRecord,
      handle: ManagedChildHandle,
      awaitingInput?: { readonly reason: AwaitingInputReason },
    ): Promise<ReattachResult>
    waiterKeyCount(): number
    releasedKeyCount(): number
  }

// A start the task host answers this fast (a dead host's refusal, an in-process child) is reported
// in the tool result; a slower one returns `starting` and its outcome arrives on the record (#10042).
// A caller that needs the child admitted (a team member must be live to be addressable) awaits
// whenLaunched(taskId).
export const START_REPORT_WINDOW_MS = 250

const NOOP_DESTRUCTION: DestructionPort = { destroyResidentTask: () => Promise.resolve() }
function ownerLockPath(stateDir: string, owner: DagTaskOwnerKey): string {
  const ownerKey = `${owner.kind}\0${owner.runId}\0${owner.nodeId}`
  const digest = createHash("sha256").update(ownerKey).digest("hex")
  const ownerDir = join(stateDir, "owner-locks")
  mkdirSync(ownerDir, { recursive: true })
  return join(ownerDir, digest)
}

// allow: SIZE_OK - one stateful manager keeps concurrency, queue, live-handle, and waiter invariants in one closure-backed implementation.
class TaskManagerImpl implements TaskManager {
  readonly workpools: WorkpoolEngine
  readonly #options: TaskManagerImplOptions
  readonly #now: () => number
  readonly #runStats = new Map<string, RunStatsTracker>()
  readonly #hostPid: number
  readonly #concurrency: TaskConcurrency
  readonly #rpcRespawnRunner: RpcRespawnRunner
  readonly #names: NameRegistry
  readonly #taskSequence = new TaskSequence()
  readonly #allocateNickname: ReturnType<typeof createNicknameAllocator>
  readonly #warnedNicknameConflicts = new Set<string>()
  readonly #live = new Map<string, LiveTask>()
  readonly #continuedRuns = new ContinuedRuns()
  // Children whose teardown rejected and that have no pid or daemon session for the orphan path. They
  // are resident for the lifecycle (eviction, idle reclaim, shutdown and TTL see them and retry their
  // teardown) but are not live children: steering never reaches them, and only a teardown that
  // succeeds releases them.
  readonly #cleanupOwners = new Map<string, ManagedChildHandle>()
  readonly #nativeFallbackExhaustions = new WeakSet<ManagedChildHandle>()
  readonly #limits: UsageLimitMemory
  // Callers can subscribe before a queued task owns a handle. Each entry is attached exactly once
  // when #launch promotes it, and its returned cleanup owns both pending and live subscriptions.
  readonly #childSubscribers = new Map<string, Map<ManagedChildListener, () => void>>()
  readonly #selfResumed = createSelfResumedListeners()
  // Release guard: latest released run_epoch per task_id. A revived task (higher epoch) can still
  // release its LATER occupancy, while a stale re-release of an already-released epoch is a no-op.
  // Keyed by task_id (not `${taskId}:${epoch}`) so growth is bounded by live tasks and forget()
  // prunes in O(1).
  readonly #released = new Map<string, number>()
  // Epoch of a failed rung whose child is still closing under a handoff. Its record already names the
  // next epoch, so the lease the live handle holds is looked up here, not on the record.
  readonly #closingRungs = new Map<string, { readonly epoch: number; readonly handle: ManagedChildHandle }>()
  readonly #waiters = new Map<string, TaskWaiter[]>()
  readonly #launching = new Map<string, Promise<unknown>>()
  // Set once session shutdown starts settling launches: a queued launch whose lane frees during
  // suspension must not start a child for a session that is going away (shutdown parks it instead).
  #shutdownStarted = false
  readonly #background = new Set<string>()
  readonly #evicting = new Set<string>()
  readonly #sendCounts = new Map<string, number>()
  readonly #stopsPending = new PendingStops()
  readonly #steering: SteeringEngine
  readonly #refusedStops: RefusedStops
  readonly #isolation: IsolationWiring
  readonly #outcome: OutcomeTracker
  readonly #runPause: ReturnType<typeof createTaskRunPause>
  readonly #creation: ChildCreationPort | undefined
  readonly #startAdmissions: ReturnType<typeof createStartAdmissions>
  readonly #heldAdmissions: HeldAdmissions
  readonly #residency = new ResidencySignal()
  readonly #barrier: AdmissionBarrier

  constructor(inputOptions: TaskManagerImplOptions) {
    const options = { ...inputOptions, admissionBarrier: inputOptions.admissionBarrier ?? new AdmissionBarrier() }
    this.#options = options
    this.#names = namesForStore(options.store)
    this.#allocateNickname = createNicknameAllocator(
      options.nicknameAgentHome ?? resolveAgentHome({ env: process.env }),
    )
    this.#limits = options.usageLimits ?? createUsageLimitMemory(() => this.#now())
    this.#barrier = options.admissionBarrier
    this.#startAdmissions = createStartAdmissions(
      options.admissionBarrier,
      options.onHeldAdmission,
      options.now ?? Date.now,
    )
    try {
      const listed = options.store.list()
      if (listed.diagnostics.length > 0) {
        log("senpi-task manager task record diagnostics while seeding id floor", { count: listed.diagnostics.length })
      }
      const maxId = listed.records.reduce<string | undefined>(
        (maximum, record) => (maximum === undefined || record.task_id > maximum ? record.task_id : maximum),
        undefined,
      )
      if (maxId !== undefined) syncTaskIdFloor(parseTaskId(maxId))
    } catch (error) {
      log("senpi-task manager failed to seed task id floor", { error: String(error) })
    }
    this.#now = options.now ?? Date.now
    this.#hostPid = options.hostPid ?? process.pid
    this.#rpcRespawnRunner = options.rpcRespawnRunner ?? new RpcProcessRunner()
    this.#concurrency =
      options.concurrency ??
      new TaskConcurrency({
        default_concurrency: options.config.default_concurrency,
        ...(options.config.provider_concurrency !== undefined && {
          provider_concurrency: options.config.provider_concurrency,
        }),
        ...(options.config.model_concurrency !== undefined && { model_concurrency: options.config.model_concurrency }),
        ...(options.config.global_concurrency !== undefined && {
          global_concurrency: options.config.global_concurrency,
        }),
      })
    this.#heldAdmissions = new HeldAdmissions({
      store: options.store,
      barrier: options.admissionBarrier,
      concurrency: this.#concurrency,
      hostPid: this.#hostPid,
      runners: options.runners,
      launch: (context) => {
        if (context.record.notify_on_terminal) this.#background.add(context.record.task_id)
        void this.#trackLaunch(context.record.task_id, context).catch((error: unknown) => {
          log("senpi-task queued launch failed", { taskId: context.record.task_id, error: String(error) })
        })
      },
    })
    const port: SteeringPort = {
      store: options.store,
      tryBeginSend: (taskId) => this.tryBeginSend(taskId),
      endSend: (taskId) => this.endSend(taskId),
      isEvicting: (taskId) => this.isEvicting(taskId),
      isLaunching: (taskId) => this.#launching.has(taskId),
      sendWhileRunHeld: createHeldSend(options.admissionBarrier, {
        liveHandle: (taskId) => this.#live.get(taskId)?.handle,
        pauseTask: (taskId, owner) => this.#runPause.pauseTask(taskId, owner),
        joinIdlePause: (taskId, owner) => this.#runPause.joinIdlePause(taskId, owner),
        holdTaskInput: (taskId, input) => this.#runPause.holdTaskInput(taskId, input),
        noteParticipant: (record, owner, childSeq) => this.#options.onPausedChild?.(record, owner, childSeq),
        load: (taskId) => this.#tryLoad(taskId) ?? undefined,
      }),
      // A rung that runtime fallback is closing is never steered, interrupted through, or revived: its
      // handle is being torn down, and the fallback path retires it once the close ends.
      liveHandle: (taskId) => {
        const handle = this.#live.get(taskId)?.handle
        return handle !== undefined && this.#closingRungs.get(taskId)?.handle === handle ? undefined : handle
      },
      dequeuePending: (taskId) => {
        const rec = this.#tryLoad(taskId)
        if (rec === null || rec === undefined) return false
        const removed = this.#concurrency.remove(rec.model, taskId)
        this.#background.delete(taskId)
        this.#settleWaiters(taskId)
        return removed
      },
      reserveForRevive: (taskId) => this.#reserveForRevive(taskId),
      prepareRevival: (record, handle) =>
        prepareLimitRevival(record, handle, {
          limits: this.#limits,
          store: options.store,
          close: () =>
            (options.destruction ?? NOOP_DESTRUCTION).destroyResidentTask(record.task_id, "fallback_handoff"),
          forget: () => this.forget(record.task_id, { path: "evict" }),
          respawn: (fresh, path) => this.respawn(fresh, path),
          reattach: (fresh, child) => this.reattach(fresh, child),
        }),
      reserveForDetachedRevive: (record) => this.#reserveForDetachedRevive(record),
      destruction: options.destruction ?? NOOP_DESTRUCTION,
      runStatsSnapshot: (taskId) => this.#runStats.get(taskId)?.snapshot(this.#now()),
      stopRequested: (taskId) => this.#stopsPending.request(taskId),
      releaseTaskLeases: (taskId) => this.#concurrency.releaseTask(taskId),
      stopSettled: (taskId, confirmedOwner) => {
        const ended = confirmedOwner === undefined ? null : this.#tryLoad(taskId)
        if (ended?.status === "cancelled" && stopOwnerKey(ended) === confirmedOwner) {
          this.#concurrency.releaseTask(taskId)
          this.#settleWaiters(taskId)
        }
        this.#stopsPending.settle(taskId, confirmedOwner)
      },
      now: this.#now,
    }
    this.#steering = createSteeringEngine(port)
    this.#refusedStops = new RefusedStops({
      store: options.store,
      deadline: options.teardownStepDeadline ?? defaultTeardownStepDeadline,
      load: (taskId) => this.#tryLoad(taskId) ?? undefined,
      liveHandle: (taskId) => this.#live.get(taskId)?.handle,
      ...(options.ownerResumeFence === undefined ? {} : { fence: options.ownerResumeFence }),
      ...(options.destruction === undefined ? {} : { destruction: options.destruction }),
      forget: (taskId) => this.forget(taskId, { path: "end" }),
    })
    this.#isolation = createIsolationWiring({
      runtime: options.isolation,
      store: options.store,
      cwd: options.cwd,
      hostPid: this.#hostPid,
      config: options.config,
    })
    this.#creation =
      options.childCreationPort ??
      (options.childPausePort === undefined ? undefined : createStagedChildCreation(options.childPausePort))
    this.#runPause = createTaskRunPause({
      store: options.store,
      concurrency: this.#concurrency,
      child: options.childPausePort,
      now: this.#now,
      ...(options.admissionBarrier === undefined ? {} : { barrier: options.admissionBarrier }),
      liveHandle: (taskId) => this.#live.get(taskId)?.handle,
      restore: (record) =>
        restorePausedChild(
          {
            store: options.store,
            hostPid: this.#hostPid,
            isProcessAlive: options.isProcessAlive ?? defaultSignaller.isAlive,
            ownerProcesses: ownerProcessViewFor(options.isProcessAlive, options.ownerProcesses),
            respawn: (paused, sessionPath) => this.respawn(paused, sessionPath, undefined, { paused: true }),
            reattach: (paused, handle) => this.reattach(paused, handle),
            liveHandle: (taskId) => this.#live.get(taskId)?.handle,
          },
          record,
        ),
      ownedByLiveHost: (record) =>
        record.host_pid !== undefined &&
        record.host_pid !== this.#hostPid &&
        (options.isProcessAlive ?? defaultSignaller.isAlive)(record.host_pid),
      track: (taskId, handle, model, epoch, turn) => this.#outcome.trackOutcome(taskId, handle, model, epoch, turn),
    })
    this.#outcome = createOutcomeTracker({
      scheduleExitConfirmation: options.scheduleExitConfirmation,
      store: options.store,
      settleIsolation: (taskId, merge) => this.#isolation.settle(taskId, merge),
      now: this.#now,
      liveHandle: (taskId) => this.#live.get(taskId)?.handle,
      tryLoad: (taskId) => this.#tryLoad(taskId),
      runStatsSnapshot: (taskId) => this.#runStats.get(taskId)?.snapshot(this.#now()),
      releaseSlot: (taskId, model, epoch) => this.#releaseSlot(taskId, model, epoch),
      forget: (taskId, options) => this.forget(taskId, options),
      settleWaiters: (taskId, terminal) => {
        this.#isolation.releaseApply(taskId)
        this.#settleWaiters(taskId, terminal)
      },
      tryRuntimeFallback: (input) => this.#tryRuntimeFallback(input),
      usageLimits: this.#limits,
      stopSettlement: (taskId) => this.#stopsPending.settlement(taskId),
      pauseSettlement: (taskId, epoch) => this.#runPause.settlement(taskId, epoch),
      parkSlot: (taskId, epoch) => this.#runPause.park(taskId, epoch),
    })
    this.workpools = createWorkpoolEngine(
      options.store.stateDir,
      createWorkpoolAdmission({
        options,
        concurrency: this.#concurrency,
        hostPid: this.#hostPid,
        get: (taskId) => this.get(taskId),
        pending: (taskId) => this.hasPendingSends(taskId),
        cancel: (taskId) => this.cancelTask(taskId),
        waitFor: (taskId, signal) => this.waitFor(taskId, { signal }),
        nextSequence: (parent) => this.#taskSequence.next(parent),
        launch: (context) => this.#launch(context),
        revive: (record, message, reservation) =>
          this.#steering.sendToTask(
            { idOrName: record.task_id, message, callerSessionId: record.parent_session_id },
            reservation,
          ),
        trackRevive: (taskId, epoch) => {
          const live = this.#live.get(taskId)
          if (live === undefined) throw new Error("Granted workpool worker lost its live handle")
          this.#runStats.set(taskId, createRunStatsTracker(this.#now(), this.#now, epoch))
          this.#outcome.trackOutcome(taskId, live.handle, live.model, epoch)
        },
        workerTools: (taskId) => [
          createWorkpoolWorkerTool({
            workpools: this.workpools,
            taskId,
            runEpoch: () => this.get(taskId)?.notification.run_epoch ?? -1,
          }),
        ],
        ...(options.kernelToolBindings === undefined ? {} : { kernelToolBindings: options.kernelToolBindings }),
      }),
      options.kernelToolBindings,
    )
    registerLifecycleReattachPorts(options.store, {
      reserve: (record) => this.#reserveForReattach(record),
      respawn: (record, resumeSessionPath) => this.respawn(record, resumeSessionPath),
      reattach: (record, handle, awaitingInput) => this.reattach(record, handle, awaitingInput),
    })
  }

  async start(spec: ManagerStartSpec): Promise<StartResult> {
    const started = await this.#startAdmissions.run(
      spec,
      undefined,
      (admitted) => this.#startAdmitted(admitted),
      spec.resumeCredential,
    )
    if (started.kind !== "started") return started
    const route = taskRoute(started.resolved_model, this.#options.resolveRouteGateway)
    return route === undefined ? started : { ...started, route }
  }

  async #startAdmitted(spec: ManagerStartSpec): Promise<StartResult> {
    spec.admission?.assertOpen()
    const refused = memberKernelToolRefusal(spec)
    if (refused !== undefined) return refused
    const resolution = await planWithWarmBarrel(this.#options.planner, spec, this.#options.modelCatalog)
    spec.admission?.assertOpen()
    if (resolution.kind === "error") return { kind: "plan_unresolved", error: resolution.error }

    return withResidentStart(
      this.#options,
      spec.parent_session_id,
      (release) => this.#startResolved(spec, resolution.plan, undefined, release),
      spec.admission,
    )
  }

  pauseTask(taskId: string, owner: RunPauseOwner) {
    return this.#runPause.pauseTask(taskId, owner)
  }

  resumePausedTask(taskId: string, request: ResumeTaskRequest) {
    return this.#runPause.resumePausedTask(taskId, request)
  }

  observeTaskHold(taskId: string, parentSessionId: string) {
    return this.#runPause.observeTaskHold(taskId, parentSessionId)
  }

  resumeLostTask(taskId: string, request: LostResumeRequest) {
    return this.#runPause.resumeLostTask(taskId, request)
  }

  holdTaskInput(taskId: string, input: HeldTaskInput) {
    return this.#runPause.holdTaskInput(taskId, input)
  }

  endLostPausedTask(taskId: string, reason: string): boolean {
    const alive = this.#options.isProcessAlive ?? defaultSignaller.isAlive
    // A paused child a live foreign host still holds is that host's to resume; it is never ended here.
    // Checked on the fresh record inside the end's own locked write, never on an earlier read.
    const ended = this.#runPause.endLostPausedTask(
      taskId,
      reason,
      (fresh) => fresh.host_pid === undefined || fresh.host_pid === this.#hostPid || !alive(fresh.host_pid),
    )
    if (ended) this.#settleWaiters(taskId)
    return ended
  }

  async startOwned(spec: ManagerStartSpec, owner: DagTaskOwner): Promise<OwnedStartResult> {
    return this.#startAdmissions.run(
      spec,
      { kind: "dag", id: owner.runId },
      (admitted) => this.#startOwnedAdmitted(admitted, owner),
      spec.resumeCredential,
    )
  }

  async #startOwnedAdmitted(spec: ManagerStartSpec, owner: DagTaskOwner): Promise<OwnedStartResult> {
    spec.admission?.assertOpen()
    const refused = memberKernelToolRefusal(spec)
    if (refused !== undefined) return refused
    const lockPath = ownerLockPath(this.#options.store.stateDir, owner)
    const resolution = await planWithWarmBarrel(this.#options.planner, spec, this.#options.modelCatalog)
    spec.admission?.assertOpen()
    if (resolution.kind === "error") return { kind: "plan_unresolved", error: resolution.error }

    return withTaskRecordLockAsync(lockPath, async () => {
      spec.admission?.assertOpen()
      const raced = ownedStartResult(this.findOwnedTasks(owner), owner, (claim) => this.#refusedStops.isLive(claim))
      if (raced !== undefined) return raced
      const result = await withResidentStart(
        this.#options,
        spec.parent_session_id,
        (release) => this.#startResolved(spec, resolution.plan, owner, release),
        spec.admission,
      )
      return result.kind === "started" ? { ...result, reused: false } : result
    })
  }

  // The LAST match wins: a retried DAG node claims the same (kind,runId,nodeId) under a new
  // execAttempt-scoped fingerprint, and task ids sort by creation, so the newest claim is the live
  // one. The superseded record keeps its dag owner marker (spawn-time launcher stripping reads it).
  findOwnedTask(owner: DagTaskOwnerKey): TaskRecord | undefined {
    return this.findOwnedTasks(owner).at(-1)
  }

  findOwnedTasks(owner: DagTaskOwnerScope): readonly TaskRecord[] {
    return ownedClaims(this.#options.store.list().records, owner)
  }

  async #startResolved(
    spec: ManagerStartSpec,
    plan: ResolvedChildPlan,
    owner?: DagTaskOwner,
    releaseResidency?: () => void,
  ): Promise<StartResult> {
    spec.admission?.assertOpen()
    const normalizeSpecName = (value: string | undefined): string | undefined => {
      const trimmed = value?.trim()
      return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed
    }

    const maxDepth = plan.maxDepth ?? this.#options.config.max_depth
    const allowedSubagents = [...(spec.allowed_subagents ?? []), ...(plan.allowedSubagents ?? [])]
    const targetAgentType = spec.subagent_type ?? plan.agentType
    const decision = decideDepthPolicy({
      childDepth: spec.depth,
      maxDepth,
      ...(targetAgentType !== undefined ? { targetAgentType } : {}),
      allowedSubagents,
    })
    if (!decision.allowed) {
      return { kind: "depth_denied", reason: decision.reason, child_depth: spec.depth, max_depth: maxDepth }
    }

    const executionMode: ExecutionMode = resolveExecutionMode({
      ...(spec.execution_mode !== undefined && { specMode: spec.execution_mode }),
      ...(plan.agentExecutionMode !== undefined && { agentMode: plan.agentExecutionMode }),
      configMode: this.#options.config.default_execution_mode,
      ...(await this.#autoExecutionMode(spec, plan)),
    })

    const requestedName = normalizeSpecName(spec.name)
    spec.admission?.assertOpen()
    const requestedRegistration =
      requestedName === undefined ? undefined : this.#names.register(spec.parent_session_id, requestedName)

    let claimed: TaskRecord
    try {
      const draft = createTaskRecord(
        {
          ...(spec.admission === undefined ? {} : { task_id: spec.admission.taskId }),
          ...buildRecordInput({
            spec,
            plan,
            name: "",
            executionMode,
            taskSeq: this.#taskSequence.next(spec.parent_session_id),
          }),
          ...(owner === undefined ? {} : { owner }),
        },
        this.#now(),
      )
      const taskId = spec.admission?.taskId ?? draft.task_id
      const claimDraft: TaskRecord = {
        ...draft,
        task_id: taskId,
        name: requestedRegistration?.name ?? taskId,
        host_pid: this.#hostPid,
      }
      claimed = claimTaskRecord(this.#options.store, claimDraft, {
        nameFollowsId: requestedRegistration === undefined,
        ...(requestedRegistration === undefined
          ? { nameAvailable: (name) => this.#names.isAvailable(spec.parent_session_id, name) }
          : {}),
      })
    } catch (error) {
      if (!(error instanceof TaskRecordCollisionError) && !(error instanceof TaskIdSpaceExhaustedError)) throw error
      if (requestedRegistration !== undefined) this.#names.release(spec.parent_session_id, requestedRegistration.name)
      return {
        kind: "start_failed",
        task_id: "",
        name: requestedName ?? "",
        ...((spec.category ?? plan.category !== undefined) ? { category: spec.category ?? plan.category } : {}),
        ...((spec.subagent_type ?? plan.agentType !== undefined)
          ? { subagent_type: spec.subagent_type ?? plan.agentType }
          : {}),
        execution_mode: executionMode,
        model: plan.model,
        ...(plan.resolved_model !== undefined ? { resolved_model: plan.resolved_model } : {}),
        run_in_background: spec.run_in_background === true,
        error_message: "task id allocation failed under contention; retry the spawn",
      }
    }

    const registration =
      requestedRegistration ?? this.#names.register(spec.parent_session_id, undefined, claimed.task_id)
    this.#names.bind(spec.parent_session_id, registration.name, claimed.task_id)
    spec.admission?.bind(claimed.task_id)
    // An earlier child already found these rungs spent: only the rungs the memory clears compete for capacity, so the
    // lane a lease holds is always the lane of the model that launches (#11383).
    const avoided = routeAroundSpentLimits(plan, this.#limits)
    if ("spent" in avoided) {
      return this.#failSpawn({
        claimed,
        registration,
        spec,
        executionMode,
        lease: undefined,
        failure_kind: "usage_limit",
        error_message: `${avoided.spent}\nEvery model in this task's fallback chain is behind a usage limit an earlier task already hit, so it was not started. Retry once the limit resets, or point this category at another provider or model in omo.json.`,
      })
    }
    const admission = admitSpill(avoided.plan, this.#concurrency, claimed.task_id, claimed.notification.run_epoch)
    const lease = admission.lease
    const effectivePlan = admission.plan
    let finalRecord: TaskRecord
    let managedSpec: ManagedStartSpec
    let isolation: PreparedIsolation | undefined
    if (this.#isolation.isolates(spec)) {
      const prepared = await this.#isolation.prepare(spec, claimed.task_id)
      if (!prepared.ok) {
        return this.#failSpawn({
          claimed,
          registration,
          spec,
          executionMode,
          lease,
          error_message: `isolation_unavailable: ${prepared.reason}`,
          failure_kind: "isolation_unavailable",
        })
      }
      isolation = prepared
    }
    try {
      const nicknames = this.#options.config.nicknames
      const configuredModelIds = nicknames?.models === undefined ? undefined : this.#options.nicknameModelIds?.()
      const reservation = reserveTaskNickname(spec, effectivePlan, nicknames, this.#allocateNickname, {
        ...(configuredModelIds === undefined ? {} : { configuredModelIds }),
        onConflict: (conflict) => {
          const key = JSON.stringify([conflict.modelId.toLowerCase(), conflict.rules])
          if (this.#warnedNicknameConflicts.has(key)) return
          this.#warnedNicknameConflicts.add(key)
          try {
            this.#options.onNicknameConflict?.(conflict)
          } catch (error) {
            log("senpi-task nickname conflict warning failed", { error: String(error) })
          }
        },
      })
      const nickname =
        reservation === undefined
          ? undefined
          : await reservation.catch((error: unknown) => {
              this.#options.onNicknameAllocationError?.(error)
              return undefined
            })
      const launchFields = {
        name: registration.name,
        model: effectivePlan.model,
        ...(effectivePlan.resolved_model === undefined ? {} : { resolved_model: effectivePlan.resolved_model }),
        ...(effectivePlan.fallback_models === undefined ? {} : { fallback_models: effectivePlan.fallback_models }),
        ...(isolation === undefined ? {} : { isolation: isolation.spec }),
        ...(nickname === undefined ? {} : { nickname }),
      }
      managedSpec = buildManagedSpec({
        record: { ...claimed, ...launchFields },
        spec,
        plan: effectivePlan,
        cwd: isolation === undefined ? this.#options.cwd : isolation.handle.mergedDir,
        stateDir: this.#options.store.stateDir,
        traceparent: this.#options.traceparentFor?.(spec.parent_session_id),
      })
      managedSpec = { ...managedSpec, ...(spec.admission === undefined ? {} : { admission: spec.admission }) }
      // Persist the mode-neutral rebuild spec for BOTH execution modes: v1 carries only safe
      // launch facts (effective prompt, instructions, tool names, cwd) - never executable tools,
      // extensions, or member env.
      const spawnSpec = buildSpawnSpecV1(managedSpec)
      const persist = {
        ...launchFields,
        spawn_spec: isolation === undefined ? spawnSpec : { ...spawnSpec, isolation: isolation.spec },
      }
      finalRecord = { ...claimed, ...persist }
      if (reservation === undefined) {
        this.#options.store.replace(finalRecord)
      } else {
        // Waiting for the nickname lock gives steering and cancellation time to update the claim.
        const stored = this.#options.store.mutate(claimed.task_id, (fresh) =>
          fresh.status === "pending" &&
          fresh.host_pid === claimed.host_pid &&
          fresh.notification.run_epoch === claimed.notification.run_epoch
            ? { ...fresh, ...persist }
            : fresh,
        )
        if (
          stored === null ||
          stored.status !== "pending" ||
          stored.host_pid !== claimed.host_pid ||
          stored.notification.run_epoch !== claimed.notification.run_epoch
        ) {
          if (isolation !== undefined) await this.#isolation.discard(claimed.task_id)
          return this.#failSpawn({
            claimed: finalRecord,
            registration,
            spec,
            executionMode,
            lease,
            error_message: "task stopped before launch",
            claimLost: true,
          })
        }
        finalRecord = stored
      }
      if (isolation !== undefined) this.#isolation.bind(finalRecord.task_id, isolation.handle, isolation.baseline)
      if (spec.run_in_background === true) this.#background.add(finalRecord.task_id)
    } catch (cause) {
      if (isolation !== undefined) await this.#isolation.discard(claimed.task_id)
      return this.#failSpawn({
        claimed,
        registration,
        spec,
        executionMode,
        lease,
        error_message: spawnFailureMessage(cause),
        cause,
      })
    }
    releaseResidency?.()
    const runner = this.#options.runners[executionMode]
    const context: LaunchContext = { record: finalRecord, managedSpec, runner, model: effectivePlan.model }
    spec.admission?.transfer()
    const startParts = {
      run_epoch: finalRecord.notification.run_epoch,
      ...(finalRecord.nickname === undefined ? {} : { nickname: finalRecord.nickname }),
      ...(isolation === undefined
        ? {}
        : { isolation: { backend: isolation.spec.backend, merged_dir: isolation.spec.merged_dir } }),
      ...(effectivePlan.resolved_model !== undefined ? { resolved_model: effectivePlan.resolved_model } : {}),
      ...(registration.warning !== undefined ? { name_warning: registration.warning } : {}),
    }

    if (lease !== undefined) {
      const launching = this.#trackLaunch(finalRecord.task_id, context)
      const reported = await settledWithin(launching, START_REPORT_WINDOW_MS)
      if (!reported.settled) {
        launching.catch((error: unknown) => {
          log("senpi-task start still admitting failed", { taskId: finalRecord.task_id, error: String(error) })
        })
        return {
          kind: "started",
          task_id: finalRecord.task_id,
          status: "running",
          starting: true,
          name: registration.name,
          ...startParts,
        }
      }
      const launched = reported.value
      if (launched.ok && launched.held !== undefined) return launched.held
      if (!launched.ok) {
        return {
          kind: "start_failed",
          task_id: finalRecord.task_id,
          name: registration.name,
          ...(finalRecord.category !== undefined ? { category: finalRecord.category } : {}),
          ...(finalRecord.agent_type !== undefined ? { subagent_type: finalRecord.agent_type } : {}),
          execution_mode: executionMode,
          model: finalRecord.model,
          ...(finalRecord.resolved_model !== undefined ? { resolved_model: finalRecord.resolved_model } : {}),
          run_in_background: spec.run_in_background === true,
          error_message: launched.error,
          ...(launched.failure_kind === undefined ? {} : { failure_kind: launched.failure_kind }),
          ...(launched.failure_reason === undefined ? {} : { failure_reason: launched.failure_reason }),
        }
      }
      return {
        kind: "started",
        task_id: finalRecord.task_id,
        status: launched.queue_position === undefined ? "running" : "pending",
        name: registration.name,
        ...(launched.queue_position === undefined ? {} : { queue_position: launched.queue_position }),
        ...startParts,
        // A start-time chain fallback rewrote both before the child came up, so the caller must be
        // told the model it actually got and the epoch its completion will arrive under.
        ...(launched.run_epoch === undefined ? {} : { run_epoch: launched.run_epoch }),
        ...(launched.resolved_model === undefined ? {} : { resolved_model: launched.resolved_model }),
        ...(launched.effective_model === undefined ? {} : { effective_model: launched.effective_model }),
      }
    }

    const position = this.#heldAdmissions.enqueue(context)
    return {
      kind: "started",
      task_id: finalRecord.task_id,
      status: "pending",
      name: registration.name,
      queue_position: position,
      ...startParts,
    }
  }

  async continueTask(
    taskIdOrName: string,
    prompt: string,
    deliverAs: "steer" | "followUp" = "followUp",
  ): Promise<ContinueResult> {
    const outcome = await this.#steering.sendToTask({ idOrName: taskIdOrName, message: prompt, deliverAs })
    return toContinueResult(outcome)
  }

  async sendToTask(input: SendInput): Promise<SendOutcome> {
    const checks = explicitSendChecks(this.#steering, this.#options.ownerResumeFence, this.#refusedStops, input)
    const answer = checks.answer === undefined ? undefined : await checks.answer
    if (answer !== undefined) return answer
    const outcome = await this.#steering.sendToTask({ ...input, idOrName: checks.taskId })
    if (outcome.kind === "steered") this.#clearAwaitingInput(outcome.task_id)
    return outcome
  }

  async interruptTask(idOrName: string, options?: InterruptOptions): Promise<InterruptOutcome> {
    const outcome = await this.#steering.interruptTask(idOrName, options)
    if (outcome.kind === "interrupted") {
      this.#removeCapacityWaiter(outcome.task_id)
      this.#releaseSlotForTask(outcome.task_id)
    }
    return outcome
  }

  async cancelTask(idOrName: string, reason?: string, options?: CancelOptions): Promise<CancelOutcome> {
    const record = this.#steering.resolveCancelTarget(idOrName, options?.caller)
    if (record === undefined && options?.caller !== undefined)
      return this.#steering.cancelTask(idOrName, reason, options)
    const taskId = record?.task_id ?? idOrName
    const refused = cancelBehindRefusedStop(this.#refusedStops, taskId, () => this.#tryLoad(taskId)?.status)
    if (refused !== undefined) return refused
    // Once merge can change the checkout, join that run. Steering again after the wait could stop a newer run.
    if (
      record !== undefined &&
      this.#isolation.applying(taskId) &&
      (options?.expectedRunEpoch === undefined || fenceRun(record, options.expectedRunEpoch) === "live")
    ) {
      const terminal = await this.waitFor(taskId)
      return {
        kind: "noop",
        task_id: taskId,
        status: terminal.status,
        reason: `Task ${taskId} had already started merging isolated changes.`,
      }
    }
    const outcome = await this.#steering.cancelTask(taskId, reason, options)
    if (outcome.kind === "cancelled") {
      this.#removeCapacityWaiter(outcome.task_id)
      this.#releaseSlotForTask(outcome.task_id)
      // A cancelled task never runs again, so no epoch of it may keep a lane slot - including a run
      // whose live handle this manager already let go of, or never had (still launching).
      this.#concurrency.releaseTask(outcome.task_id)
      this.#settleWaiters(outcome.task_id)
    }
    return outcome
  }

  get(taskId: string): TaskRecord | undefined {
    const record = this.#tryLoad(taskId)
    if (record === null) return undefined
    // Same live projection list() applies, so a direct read and an enumerated read of the same
    // record never disagree on host liveness or last-seen metadata.
    const handle = this.#live.get(taskId)?.handle
    const liveness = handle?.liveness?.()
    const lastSeen = handle?.lastSeen?.()
    let projected = record
    if (liveness !== undefined) projected = { ...projected, host_liveness: liveness }
    if (lastSeen !== undefined) projected = { ...projected, last_seen_at: new Date(lastSeen).toISOString() }
    return projected
  }

  // senpi#3266: the one-step action out of "resumed, waiting for input" that keeps the work. The
  // flagged task's dead session is abandoned and a FRESH child launches from the persisted prompt,
  // under the same task identity and a new run epoch. Only a non-terminal flagged task may take it.
  // A caller resolves only its own tasks unless allScope; no caller resolves across sessions.
  async redispatchTask(
    idOrName: string,
    callerSessionId?: string,
    allScope?: boolean,
    onResolvedTarget?: Parameters<NonNullable<TaskManager["redispatchTask"]>>[3],
  ): Promise<RedispatchOutcome> {
    const listed = this.list({ scope: "all" }).map((entry) => entry.record)
    const record = resolveSendTarget(
      { load: (taskId) => listed.find((entry) => entry.task_id === taskId), list: () => listed },
      idOrName,
      { ...(callerSessionId === undefined ? {} : { callerSessionId }), ...(allScope === true ? { allScope } : {}) },
    )
    if (record === undefined) return redispatchNotFound(idOrName)
    onResolvedTarget?.(record)
    // One re-dispatch per task at a time, across processes too: a second caller waits, then re-reads
    // the record and finds the flag already cleared instead of spawning a second child.
    return withTaskRecordLockAsync(
      redispatchLockPath(this.#options.store.stateDir, record.task_id),
      () => this.#redispatchLocked(record.task_id),
      { holderWaitMs: REDISPATCH_HOLDER_WAIT_MS },
    )
  }

  async #redispatchLocked(taskId: string): Promise<RedispatchOutcome> {
    const record = this.#tryLoad(taskId)
    if (record === null || record === undefined) return { kind: "not_found", reason: `No task named ${taskId}.` }
    const refused = redispatchRefusal(record)
    if (refused !== undefined) return refused
    const epoch = record.notification.run_epoch
    const nextEpoch = nextRunEpoch(record)
    // The fresh run takes over the abandoned run's lane slot in place; a run that held none must win
    // a free one, or nothing is torn down and the task stays flagged for a later retry.
    if (
      !this.#concurrency.transferLease(taskId, epoch, nextEpoch) &&
      !this.#concurrency.tryAcquire(record.model, taskId, nextEpoch)
    ) {
      return {
        kind: "capacity_deferred",
        task_id: taskId,
        reason: `The ${record.model} lane is full; re-dispatch ${taskId} again once a slot frees.`,
      }
    }
    const releaseLease = (): void => this.#concurrency.releaseLease(taskId, nextEpoch)
    // The abandoned run's settling outcome must never terminalize the task the fresh child continues.
    this.#outcome.release(taskId)
    this.#runPause.forget(taskId)
    try {
      await this.#abandonForRedispatch(taskId)
    } catch (error) {
      releaseLease()
      return this.#failRedispatch(taskId, `the old session could not be closed: ${String(error)}`)
    }
    const fresh = this.#tryLoad(taskId)
    if (
      fresh === null ||
      fresh === undefined ||
      fresh.notification.run_epoch !== epoch ||
      fresh.host_pid !== record.host_pid
    ) {
      releaseLease()
      return {
        kind: "invalid_state",
        task_id: taskId,
        reason: `Task ${taskId} moved on while its old session was closing; nothing was re-dispatched.`,
      }
    }
    // The old child is gone now: only a task that became terminal (a cancel won) stops the relaunch.
    // A flag withdrawn mid-teardown (a delivery that read the old handle first) must not strand the
    // record with no child behind it, so it no longer refuses here.
    if (isTerminalRecord(fresh)) {
      releaseLease()
      return {
        kind: "invalid_state",
        task_id: taskId,
        reason: `Task ${taskId} is ${fresh.status}; it ended while its old session was closing, so nothing was re-dispatched.`,
      }
    }
    const respawned = await this.respawn(fresh, undefined)
    if (!respawned.ok) {
      releaseLease()
      return this.#failRedispatch(taskId, `a fresh child could not launch: ${respawned.reason}`)
    }
    // reattach tears the handle down itself on every refusal.
    const reattached = await this.reattach(fresh, respawned.handle)
    if (!reattached.ok) {
      releaseLease()
      return this.#failRedispatch(taskId, `the fresh child could not attach: ${reattached.reason}`)
    }
    return {
      kind: "redispatched",
      task_id: taskId,
      run_epoch: this.#tryLoad(taskId)?.notification.run_epoch ?? nextEpoch,
    }
  }

  // The old child is ended; the record keeps its residency and owner for the fresh child. Without a
  // lifecycle port (a minimal manager) the handle is ended here, the way a refused reattach ends one.
  // The handle leaves #live BEFORE its child is stopped, so the outcome that stop settles is no longer
  // owned and cannot terminalize the record; it is held as a cleanup owner until its dispose lands.
  async #abandonForRedispatch(taskId: string): Promise<void> {
    const live = this.#live.get(taskId)
    if (live !== undefined) {
      live.unsubscribe()
      this.#live.delete(taskId)
      this.#holdForCleanup(taskId, live.handle)
    }
    this.forget(taskId, { path: "park" })
    const destruction = this.#options.destruction
    if (destruction !== undefined) await destruction.destroyResidentTask(taskId, "redispatch")
    else if (live !== undefined) await discardManagedHandle(this.#cleanupOwners.get(taskId) ?? live.handle)
  }

  // The old session is already gone, so a re-dispatch that cannot finish ends the task with the reason
  // rather than leaving a running record no child stands behind. A cancel that won the race stands.
  async #failRedispatch(taskId: string, cause: string): Promise<RedispatchOutcome> {
    const reason = `Re-dispatch failed: ${cause}`
    this.#options.store.transition(taskId, { type: "fail", timestamp: nowIso(this.#now), error_message: reason })
    const destruction = this.#options.destruction
    if (destruction === undefined) this.forget(taskId, { path: "end" })
    else {
      await destruction.destroyResidentTask(taskId, "cancel").catch((error: unknown) => {
        log("senpi-task failed re-dispatch teardown rejected", { taskId, error: String(error) })
      })
    }
    return { kind: "respawn_failed", task_id: taskId, reason }
  }

  // senpi#3266: the flag says the child cannot move on its own; demonstrated motion withdraws it.
  #clearAwaitingInput(taskId: string): void {
    if (this.#tryLoad(taskId)?.awaiting_input === undefined) return
    this.#options.store.mutate(taskId, (fresh) => {
      if (fresh.awaiting_input === undefined) return fresh
      const { awaiting_input: _withdrawn, ...rest } = fresh
      return { ...rest, updated_at: nowIso(this.#now) }
    })
  }

  hasPendingSends(taskId: string): boolean {
    return (this.#sendCounts.get(taskId) ?? 0) > 0 || (this.#steering.hasPendingSends(taskId) ?? false)
  }

  hasInFlightSends(taskId: string): boolean {
    return (this.#sendCounts.get(taskId) ?? 0) > 0 || this.#steering.hasInFlightSends(taskId)
  }

  tryClaimEviction(taskId: string): boolean {
    if ((this.#sendCounts.get(taskId) ?? 0) > 0 || this.#evicting.has(taskId)) return false
    this.#evicting.add(taskId)
    return true
  }

  releaseEviction(taskId: string): void {
    this.#evicting.delete(taskId)
  }

  isEvicting(taskId: string): boolean {
    return this.#evicting.has(taskId)
  }

  tryBeginSend(taskId: string): boolean {
    if (this.#evicting.has(taskId)) return false
    this.#sendCounts.set(taskId, (this.#sendCounts.get(taskId) ?? 0) + 1)
    return true
  }

  endSend(taskId: string): void {
    const count = this.#sendCounts.get(taskId) ?? 0
    if (count <= 1) {
      this.#sendCounts.delete(taskId)
      // The last pending send drained: a terminal resident that was unevictable is evictable now.
      this.#residency.notify(this.#tryLoad(taskId)?.parent_session_id)
    } else {
      this.#sendCounts.set(taskId, count - 1)
    }
  }

  get concurrency(): TaskConcurrency {
    return this.#concurrency
  }

  withdrawAdmissions(taskIds: readonly string[]): void {
    this.#heldAdmissions.withdraw(taskIds)
  }

  async resumeHeldTask(participant: PauseParticipant, credential: ResumeCredential): Promise<HeldAdmissionResult> {
    return this.#heldAdmissions.resume(participant, credential)
  }

  findTaskByChildSession(sessionId: string): TaskRecord | undefined {
    return this.#options.store
      .list()
      .records.find(
        (record) =>
          record.child_session_id === sessionId && record.status === "running" && this.#live.has(record.task_id),
      )
  }

  list(scope: ListScope): readonly ListedTask[] {
    const records = this.#options.store.list().records
    const filtered = scope.scope === "all" ? records : records.filter((record) => inSession(record, scope.session_id))
    return filtered.map((record) => {
      const liveness = this.#live.get(record.task_id)?.handle.liveness?.()
      if (liveness !== undefined) record = { ...record, host_liveness: liveness }
      const lastSeen = this.#live.get(record.task_id)?.handle.lastSeen?.()
      if (lastSeen !== undefined) record = { ...record, last_seen_at: new Date(lastSeen).toISOString() }
      const position =
        record.status === "pending" ? this.#concurrency.queuePosition(record.model, record.task_id) : undefined
      return position === undefined ? { record } : { record, queue_position: position }
    })
  }

  forget(taskId: string, options: ForgetOptions): void {
    const stopped = this.#tryLoad(taskId)
    if (stopped?.killed === true && isTerminalRecord(stopped)) {
      this.#removeCapacityWaiter(taskId)
      this.#concurrency.releaseTask(taskId)
    }
    // A cancel tears the child down through here before its caller releases the slot, and the live
    // entry that names the stopped run's lease is gone after this line.
    if (this.#tryLoad(taskId)?.status === "cancelled") this.#releaseSlotForTask(taskId)
    // Eviction, suspension, and destruction all land here; each frees (or is about to free) a slot.
    this.#residency.notify(this.#tryLoad(taskId)?.parent_session_id)
    // The outcome tracker stops settling a handle once it is forgotten, so a run suspended here
    // never reaches its own release: free its lane now or every suspension leaks a slot (#8973).
    this.#releaseSlotForTask(taskId)
    this.#outcome.release(taskId)
    this.#runPause.forget(taskId)
    this.#heldAdmissions.forget(taskId)
    this.#live.get(taskId)?.unsubscribe()
    this.#live.delete(taskId)
    const subscribers = this.#childSubscribers.get(taskId)
    if (subscribers !== undefined) {
      for (const unsubscribe of subscribers.values()) unsubscribe()
      this.#childSubscribers.delete(taskId)
    }
    this.#background.delete(taskId)
    this.#released.delete(taskId)
    this.#runStats.delete(taskId)
    // Queue ownership follows the teardown path, never the status of the turn being released.
    if (options.path === "end") this.#steering.dropPending(taskId, options.reason ?? "task_forgotten")
    this.#settleWaiters(taskId)
  }

  getResidentHandle(taskId: string): ManagedChildHandle | undefined {
    return this.#live.get(taskId)?.handle ?? this.#cleanupOwners.get(taskId)
  }

  subscribeChild(taskId: string, listener: ManagedChildListener): () => void {
    const live = this.#live.get(taskId)?.handle
    // Idempotent cleanup: callers (task_output waits) may release twice, and the manager sweeps too.
    if (live !== undefined) return onceOnly(live.subscribe(listener))
    const subscribers = this.#childSubscribers.get(taskId) ?? new Map<ManagedChildListener, () => void>()
    this.#childSubscribers.set(taskId, subscribers)
    // Pending listeners have no handle yet. A placeholder lets cleanup remove them before promotion.
    subscribers.set(listener, () => {
      subscribers.delete(listener)
      if (subscribers.size === 0) this.#childSubscribers.delete(taskId)
    })
    return () => subscribers.get(listener)?.()
  }

  subscribeSelfResumed(taskId: string, listener: () => void): () => void {
    return this.#selfResumed.subscribe(taskId, listener)
  }

  runStatsSnapshot(taskId: string): TaskRunStats | undefined {
    return this.#runStats.get(taskId)?.snapshot(this.#now())
  }
  // The in-flight stats tagged with the run they measure; undefined when no tracker or its run is unknown.
  liveRunStats(taskId: string): LiveRunStats | undefined {
    const tracker = this.#runStats.get(taskId)
    return tracker?.runStartEpoch === undefined
      ? undefined
      : { runStartEpoch: tracker.runStartEpoch, stats: tracker.snapshot(this.#now()) }
  }

  residentTaskIds(): readonly string[] {
    return [...new Set([...this.#live.keys(), ...this.#cleanupOwners.keys()])]
  }

  residencyChanged(parentSessionId: string): Promise<void> {
    return this.#residency.changed(parentSessionId)
  }

  promoteToBackground(taskId: string): boolean {
    const promoted = !this.wasBackground(taskId)
    this.#background.add(taskId)
    // Background intent must survive the owning process: a resumed manager reads the RECORD to
    // decide terminal notification, so promotion is persisted, not just held in memory.
    // A promoted task is neither a background spawn nor a plain foreground run: the mode records
    // the hand-off so terminal accounting keeps the two populations apart.
    this.#options.store.mutate(taskId, (record) => {
      const backgroundMode = promotedBackgroundMode(record)
      if (record.notify_on_terminal && record.background_mode === backgroundMode) return record
      return { ...record, notify_on_terminal: true, background_mode: backgroundMode }
    })
    return promoted
  }

  // The record is authoritative (it outlives this process); the in-memory set only answers for
  // tasks whose record is unsaved or unreadable.
  wasBackground(taskId: string): boolean {
    const record = this.#tryLoad(taskId)
    if (record === null) return this.#background.has(taskId)
    return record.notify_on_terminal
  }

  respawn(
    record: TaskRecord,
    resumeSessionPath?: string,
    credential?: ResumeCredential,
    options?: { readonly paused?: boolean },
  ): Promise<RespawnResult> {
    const routed = routeAroundSpentLimits(record, this.#limits)
    if ("spent" in routed)
      return Promise.resolve({ ok: false, disposition: "retryable", code: "usage_limit", reason: routed.spent })
    if (routed.plan !== record) {
      const updated = this.#options.store.mutate(record.task_id, (fresh) =>
        fresh.host_pid === record.host_pid && fresh.notification.run_epoch === record.notification.run_epoch
          ? {
              ...fresh,
              model: routed.plan.model,
              resolved_model: routed.plan.resolved_model,
              fallback_models: routed.plan.fallback_models,
            }
          : fresh,
      )
      if (updated === null || updated.model !== routed.plan.model)
        return Promise.resolve({
          ok: false,
          disposition: "retryable",
          code: "respawn_failed",
          reason: "task changed before limit routing",
        })
      record = updated
    }
    return admitRespawn(
      this.#barrier,
      record,
      credential,
      (checkLaunch) =>
        respawnWithWorkpool(
          {
            record,
            ...(options?.paused === true ? { paused: true } : {}),
            sessionPath: resumeSessionPath,
            stateDir: this.#options.store.stateDir,
            runners: this.#options.runners,
            rpcRunner: this.#rpcRespawnRunner,
            beforeLaunch: () => {
              checkLaunch()
              // Respawn bypasses start's status transition; persist the same durable launch boundary
              // without changing the status or epoch that lifecycle reattachment owns. It is also the last
              // point before the child runs: a stop, a kill or another owner that landed while the revival
              // was preparing refuses the launch here instead of starting work nobody will keep.
              let moved = false
              const stamped = this.#options.store.mutate(record.task_id, (fresh) => {
                moved =
                  (isTerminalRecord(fresh) && !isTerminalRecord(record)) ||
                  fresh.killed === true ||
                  fresh.host_pid !== record.host_pid ||
                  fresh.notification.run_epoch !== record.notification.run_epoch
                return moved || fresh.started_at !== undefined ? fresh : { ...fresh, started_at: nowIso(this.#now) }
              })
              if (stamped === null) throw new Error(`Task record not found before respawn: ${record.task_id}`)
              if (moved) throw new Error(`Task ${record.task_id} was stopped or moved before its respawn launched`)
            },
            ...(this.#options.trustedRespawnLaunch === undefined
              ? {}
              : { trustedLaunch: this.#options.trustedRespawnLaunch }),
            ...(this.#options.resolveInheritedExtensions === undefined
              ? {}
              : { inheritedExtensions: this.#options.resolveInheritedExtensions }),
          },
          this.workpools,
          () => this.get(record.task_id)?.notification.run_epoch ?? -1,
        ),
      options?.paused === true,
    )
  }

  async reattach(
    record: TaskRecord,
    handle: ManagedChildHandle,
    awaitingInput?: { readonly reason: AwaitingInputReason },
  ): Promise<ReattachResult> {
    const followContinuation = this.#continuedRuns.follower(record.task_id, handle)
    const result = await reattachManagedTask({
      record,
      handle,
      store: this.#options.store,
      hostPid: this.#hostPid,
      now: this.#now,
      isAttached: (taskId) => this.#live.has(taskId),
      attachLive: (fresh, attachedHandle) => {
        const unsubscribe = this.#subscribeChildFacts(attachedHandle, fresh.task_id)
        this.#live.set(fresh.task_id, { handle: attachedHandle, model: fresh.model, unsubscribe })
        this.#attachChildSubscribers(fresh.task_id, attachedHandle)
        return unsubscribe
      },
      detachLive: (taskId, attachedHandle, unsubscribe) => {
        unsubscribe()
        if (this.#live.get(taskId)?.handle === attachedHandle) this.#live.delete(taskId)
      },
      destroyAttached: (taskId: string) =>
        (this.#options.destruction ?? NOOP_DESTRUCTION).destroyResidentTask(taskId, "revive_failure"),
      armOutcome: (fresh, attachedHandle, epoch) => {
        this.#outcome.trackOutcome(fresh.task_id, attachedHandle, fresh.model, epoch)
        void this.#steering.notifyStarted(fresh.task_id)
      },
      ...(awaitingInput === undefined ? {} : { awaitingInput }),
      ...(followContinuation === undefined ? {} : { followContinuation }),
    })
    // A concurrent revival attached first: this one is done when that one has decided its continued run.
    if (!result.ok && result.kind === "already_attached") await this.#continuedRuns.settled(record.task_id)
    const paused = result.ok ? this.get(record.task_id) : undefined
    if (paused?.status === "paused") this.#runPause.park(paused.task_id, paused.notification.run_epoch)
    // The flag is user-visible state: a live progress row leaves "starting" for
    // "resumed, waiting for input" the moment the stamp lands, not on the next poll.
    if (awaitingInput !== undefined && result.ok) {
      for (const listener of this.#childSubscribers.get(record.task_id)?.keys() ?? []) {
        listener({ type: TASK_AWAITING_INPUT_EVENT })
      }
    }
    return result
  }

  /**
   * Session shutdown first gives in-flight first launches up to boundMs to be admitted, so the
   * normal suspension parks them like any resident child. A launch still unadmitted after that is
   * parked here like a pending record (persisted_only, host ownership cleared): its late admission
   * then fails the launch-ownership check and is torn down, and a resumed session relaunches it.
   */
  async settleLaunchesForShutdown(boundMs: number): Promise<void> {
    this.#shutdownStarted = true
    const inFlight = [...this.#launching.values()].map((launch) =>
      launch.then(
        () => undefined,
        () => undefined,
      ),
    )
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (boundMs > 0) {
        const bound = new Promise<void>((resolveBound) => {
          timer = setTimeout(resolveBound, boundMs)
        })
        const runners = [...Object.values(this.#options.runners), this.#rpcRespawnRunner]
        const settleTeardowns = () =>
          Promise.all(
            runners.map(async (runner) => {
              try {
                await runner.settleTeardowns?.()
              } catch (error) {
                log("senpi-task shutdown teardown failed", { error: String(error) })
              }
            }),
          )
        const settled = Promise.all([
          settleTeardowns(),
          // A launch can register detached cleanup after the initial teardown snapshot.
          Promise.all(inFlight).then(settleTeardowns),
        ])
        await Promise.race([settled, bound])
      }
    } finally {
      clearTimeout(timer)
      for (const taskId of this.#launching.keys()) this.#parkUnadmittedLaunch(taskId)
    }
  }

  // Parks only a launch that is still this host's and has never reached a child: no session, no pid.
  // started_at goes too, so revival reads it as never started and relaunches it fresh instead of
  // deferring it for a transcript that never existed. A launch cancelled or admitted meanwhile is left alone.
  #parkUnadmittedLaunch(taskId: string, run?: LaunchRun): boolean {
    let parked = false
    this.#options.store.mutate(taskId, (fresh) => {
      if (fresh.status !== "running" || fresh.host_pid !== this.#hostPid) return fresh
      if (run !== undefined && !ownsRun(run, fresh)) return fresh
      if (fresh.killed === true || fresh.cancel_requested !== undefined) return fresh
      if (fresh.child_session_id !== undefined || fresh.host_session !== undefined || fresh.pid !== undefined)
        return fresh
      parked = true
      const { host_pid: _hostPid, host_claim: _hostClaim, started_at: _startedAt, ...rest } = fresh
      return { ...rest, residency_state: "persisted_only", updated_at: nowIso(this.#now) }
    })
    if (parked) {
      this.#options.store.appendEvent(taskId, {
        type: "suspended",
        payload: { reason: "session_shutdown_before_admission" },
      })
    }
    return parked
  }

  /** Settles once the task's in-flight launch has settled, admitted or refused; at once when none is in flight. */
  whenLaunched(taskId: string): Promise<void> {
    return (this.#launching.get(taskId) ?? Promise.resolve()).then(
      () => undefined,
      () => undefined,
    )
  }

  waitFor(taskId: string, options?: { readonly signal?: AbortSignal }): Promise<TaskRecord> {
    const signal = options?.signal
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("waitFor aborted"))
    const id = parseTaskId(taskId)
    const current = this.#tryLoad(id)
    if (current !== null && current !== undefined && isTerminalRecord(current)) return Promise.resolve(current)
    const list = this.#waiters.get(id) ?? []
    if (signal === undefined) {
      // task_output races completion.then() against a timeout without a catch; keeping this path
      // resolve-only is safe until that caller starts passing an AbortSignal.
      return new Promise((resolve) => {
        list.push({ resolve, reject: () => undefined, cleanup: () => undefined })
        this.#waiters.set(id, list)
      })
    }
    return new Promise((resolve, reject) => {
      const onAbort = (): void => {
        const index = list.indexOf(waiter)
        if (index < 0) return
        list.splice(index, 1)
        if (list.length === 0) this.#waiters.delete(id)
        waiter.reject(signal.reason ?? new Error("waitFor aborted"))
      }
      const waiter: TaskWaiter = {
        resolve,
        reject,
        cleanup: () => signal.removeEventListener("abort", onAbort),
      }
      list.push(waiter)
      this.#waiters.set(id, list)
      signal.addEventListener("abort", onAbort, { once: true })
    })
  }

  // Test-only observability for proving waitFor never retains empty waiter-map keys.
  waiterKeyCount(): number {
    return this.#waiters.size
  }

  // Test-only observability for proving the release guard never grows unboundedly across revives.
  releasedKeyCount(): number {
    return this.#released.size
  }

  #trackLaunch(taskId: string, context: LaunchContext): Promise<LaunchOutcome> {
    const launching = this.#launch(context)
    this.#heldAdmissions.track(context, launching)
    this.#launching.set(taskId, launching)
    void launching
      .finally(() => {
        if (this.#launching.get(taskId) === launching) this.#launching.delete(taskId)
      })
      .catch(() => undefined)
    return launching
  }

  async #launch(initial: LaunchContext): Promise<LaunchOutcome> {
    return launchTask(initial, {
      store: this.#options.store,
      now: this.#now,
      creation: this.#creation,
      isShuttingDown: () => this.#shutdownStarted,
      parkRetiredLaunch: ({ record }) =>
        this.#options.config.resume_children !== false &&
        this.#background.has(record.task_id) &&
        this.#parkUnadmittedLaunch(record.task_id, launchRunOf(record)),
      release: (context) =>
        this.#releaseSlot(context.record.task_id, context.model, context.record.notification.run_epoch),
      settleWaiters: (taskId, terminal) => {
        if (terminal !== undefined && isTerminalRecord(terminal)) {
          this.#names.release(terminal.parent_session_id, terminal.name ?? taskId)
          this.#background.delete(taskId)
        }
        this.#settleWaiters(taskId, terminal)
      },
      dropPending: (taskId) => this.#steering.dropPending(taskId, "cancelled"),
      advance: (context, error) => this.#advanceStartFallback(context, error),
      failure: (record, error) => this.#recordStartFailure(record, error),
      load: (taskId) => this.#tryLoad(taskId),
      owns: (context, record) => this.#ownsLaunch(context, record),
      discard: (context, handle) => this.#discardStaleLaunch(context, handle),
      forget: (taskId) => this.forget(taskId, { path: "end", reason: "target_gone" }),
      park: (context) => this.#runPause.park(context.record.task_id, context.record.notification.run_epoch),
      paused: (context, owner, childSeq) => {
        const record = this.#options.store.load(context.record.task_id)
        if (record !== null) this.#options.onPausedChild?.(record, owner, childSeq)
      },
      track: (context, handle, turn) =>
        this.#outcome.trackOutcome(
          context.record.task_id,
          handle,
          context.model,
          context.record.notification.run_epoch,
          turn,
        ),
      install: ({ record, managedSpec, runner, model }, handle) => {
        const unsubscribe = this.#subscribeChildFacts(handle, record.task_id)
        this.#live.set(record.task_id, { handle, model, unsubscribe, managedSpec, runner })
        this.#attachChildSubscribers(record.task_id, handle)
        this.#recordSpawnFacts(record.task_id, handle)
        void this.#isolation.stamp(record.task_id, handle)
      },
    })
  }

  #recordStartFailure(record: TaskRecord, error: unknown): ReturnType<typeof describeStartFailure> {
    const fresh = this.#tryLoad(record.task_id)
    const original = this.#describeStartFailure(fresh, error)
    const queued = fresh?.pending_steering?.length ?? 0
    const park =
      queued > 0 &&
      (fresh?.host_session !== undefined ||
        newestSessionPath({ store: this.#options.store }, record.task_id) !== undefined)
    const failure = {
      ...original,
      errorMessage: park ? original.errorMessage : withDroppedSteeringNotice(original.errorMessage, queued),
    }
    if (!failOwnedRun(this.#options.store, launchRunOf(record), nowIso(this.#now), failure)) return original
    this.#options.store.appendEvent(record.task_id, {
      type: "task_start_failed",
      payload: { error_message: failure.errorMessage, ...failure.eventFacts },
    })
    if (park)
      this.#options.store.transition(record.task_id, {
        type: record.execution_mode === "process" ? "detach_rpc" : "persist_only",
        timestamp: nowIso(this.#now),
      })
    else if (queued > 0) this.#steering.dropPending(record.task_id, "target_gone")
    return failure
  }

  // A start refusal that ends a walked chain fails typed and lists every designated model it tried.
  #describeStartFailure(record: TaskRecord | null, error: unknown): ReturnType<typeof describeStartFailure> {
    const described = describeStartFailure(error)
    const walked = record?.model_refusals ?? []
    if (record == null || walked.length === 0 || !RunnerError.is(error)) return described
    if (error.failure.kind !== "model_unavailable" && startCredentialsRefusal(error) === undefined) return described
    const final = refusalOf(record, error.failure.message, nowIso(this.#now))
    return {
      ...described,
      errorMessage: `${described.errorMessage}\n${describeExhaustedChain(record, [...walked, final])}`,
      failureKind: MODEL_CHAIN_EXHAUSTED,
      eventFacts: { ...described.eventFacts, failure_kind: MODEL_CHAIN_EXHAUSTED },
    }
  }

  /**
   * Advance a refused start onto the next entry of its model chain.
   *
   * Two failures qualify: `model_unavailable` ("THIS child cannot serve THIS model") and a prompt the
   * engine refused because the model's provider has no usable credentials (#10806), which also skips
   * the rest of that provider's rungs. A different model is a real remedy for both. Every other kind -
   * a depth refusal, a failed session create - would reproduce identically on the next entry and
   * walking would just multiply one failure into N.
   *
   * The epoch MUST advance. `#releaseSlot` is guarded per (task, epoch) and records the highest
   * epoch it has released, so retrying under the same epoch would make the eventual completion's
   * release a silent no-op and leak the lane's lease for the life of the process.
   */
  #advanceStartFallback(
    context: LaunchContext,
    error: unknown,
  ):
    | { kind: "retry"; context: LaunchContext }
    | { kind: "queued"; runEpoch: number; resolvedModel: ResolvedModelRecord | undefined; queuePosition: number }
    | { kind: "stale" }
    | undefined {
    const credentials = startCredentialsRefusal(error)
    if (!RunnerError.is(error) || (error.failure.kind !== "model_unavailable" && credentials === undefined))
      return undefined
    const record = this.#tryLoad(context.record.task_id)
    // A stop (or another owner) that landed while this start was refusing must end the walk here.
    if (!this.#ownsLaunch(context, record)) return { kind: "stale" }
    const chain =
      credentials === undefined ? (record.fallback_models ?? []) : chainWithoutRefusingProvider(record, credentials)
    const remainingModels = chain.filter((model) => !this.#limits.familySpent(model.provider, model.model_id))
    const nextModel = remainingModels[0]
    if (nextModel === undefined) return undefined

    this.#releaseSlot(record.task_id, context.model, record.notification.run_epoch)

    const nextEpoch = nextRunEpoch(record)
    const nextRecord: TaskRecord = {
      ...withRefusal(record, refusalOf(record, error.failure.message, nowIso(this.#now))),
      model: nextModel.display,
      resolved_model: nextModel,
      fallback_models: remainingModels.slice(1),
      fallback_attempts: [
        ...(record.fallback_attempts ?? (record.resolved_model === undefined ? [] : [record.resolved_model])),
        nextModel,
      ],
      updated_at: nowIso(this.#now),
      notification: { ...record.notification, run_epoch: nextEpoch },
      ...(isFallbackHandoff(record) ? { fallback_handoff_epoch: nextEpoch } : {}),
    }
    let advanced = false
    this.#options.store.mutate(record.task_id, (fresh) => {
      if (!this.#ownsLaunch(context, fresh)) return fresh
      advanced = true
      return nextRecord
    })
    if (!advanced) return { kind: "stale" }
    const failure = describeStartFailure(error)
    this.#options.store.appendEvent(record.task_id, {
      type: "task_model_fallback",
      payload: {
        from_model: record.model,
        to_model: nextModel.display,
        error_message: failure.errorMessage,
        ...failure.eventFacts,
      },
    })

    const nextContext: LaunchContext = {
      record: nextRecord,
      managedSpec: nextRungManagedSpec(context.managedSpec, nextModel, {
        fallbackModels: nextRecord.fallback_models ?? [],
      }),
      runner: context.runner,
      model: nextModel.display,
    }
    if (this.#concurrency.tryAcquire(nextModel.display, record.task_id, nextEpoch)) {
      return { kind: "retry", context: nextContext }
    }
    const queuePosition = this.#concurrency.enqueue(nextModel.display, record.task_id, nextEpoch, () => {
      void this.#launchRuntimeFallback(nextContext)
    })
    // The fallback model's lane is full: nothing runs until a slot frees. Say so on the record
    // instead of leaving a bare `running` with no child behind it (omo#9069).
    const queued = { model: nextModel.display, queued_at: nowIso(this.#now), queue_position: queuePosition }
    this.#options.store.mutate(record.task_id, (fresh) =>
      fresh.notification.run_epoch === nextEpoch ? { ...fresh, start_queued: queued } : fresh,
    )
    this.#options.store.appendEvent(record.task_id, { type: "task_start_queued", payload: queued })
    return { kind: "queued", runEpoch: nextEpoch, resolvedModel: nextModel, queuePosition }
  }

  /**
   * The `auto` resolution, asked ONLY when nothing more specific already decided and the config
   * really says `auto` - a user-set mode or a per-agent override must never make a parent session
   * ensure the daemon. The gate memoizes, so one parent session asks at most once and every later
   * child reuses that answer even after the daemon goes down.
   */
  async #autoExecutionMode(
    spec: ManagerStartSpec,
    plan: ResolvedChildPlan,
  ): Promise<{ readonly autoMode?: ExecutionMode }> {
    const gate = this.#options.executionModeGate
    if (gate === undefined || this.#options.config.default_execution_mode !== "auto") return {}
    if (spec.execution_mode !== undefined || plan.agentExecutionMode !== undefined) return {}
    return { autoMode: await gate.ensure() }
  }

  #attachChildSubscribers(taskId: string, handle: ManagedChildHandle): void {
    const subscribers = this.#childSubscribers.get(taskId)
    if (subscribers === undefined) return
    for (const [listener] of subscribers) {
      const detach = handle.subscribe(listener)
      subscribers.set(
        listener,
        onceOnly(() => {
          detach()
          subscribers.delete(listener)
          if (subscribers.size === 0) this.#childSubscribers.delete(taskId)
        }),
      )
    }
  }

  // Persist spawn-time facts onto the running record: OS pid (rpc children) and the child's own
  // session id (both modes) so task_output, session_start reconciliation, and external readers
  // (omo-desktop) can join a grandchild session back to this task. Pure folds live in
  // recordSpawnedPid / recordSpawnedChildSession; already-terminal records are left untouched.
  // One exit for every pre-launch refusal: the lease, the reserved name, the background flag and the
  // record's start/fail transitions are released together, so a refusal can never strand capacity.
  #failSpawn(input: {
    readonly claimed: TaskRecord
    readonly registration: { readonly name: string }
    readonly spec: ManagerStartSpec
    readonly executionMode: ExecutionMode
    readonly lease: { release(): void } | undefined
    readonly error_message: string
    readonly cause?: unknown
    readonly failure_kind?: Extract<StartResult, { kind: "start_failed" }>["failure_kind"]
    readonly claimLost?: true
  }): StartResult {
    const { claimed, registration, spec, executionMode, lease } = input
    lease?.release()
    if (registration.name !== claimed.name) this.#names.release(spec.parent_session_id, registration.name)
    this.#background.delete(claimed.task_id)
    let errorMessage = input.error_message
    if (!input.claimLost) {
      errorMessage = persistSpawnRefusal(this.#options.store, claimed, {
        timestamp: nowIso(this.#now),
        message: input.error_message,
        ...(input.failure_kind === "usage_limit" ? { failureKind: input.failure_kind } : {}),
        ...(input.cause === undefined ? {} : { cause: input.cause }),
      })
    }
    const terminal = this.#tryLoad(claimed.task_id)
    if (terminal !== null && isTerminalRecord(terminal)) this.#names.releaseTask(terminal)
    return {
      kind: "start_failed",
      task_id: claimed.task_id,
      name: registration.name,
      ...(claimed.category !== undefined ? { category: claimed.category } : {}),
      ...(claimed.agent_type !== undefined ? { subagent_type: claimed.agent_type } : {}),
      execution_mode: executionMode,
      model: claimed.model,
      ...(claimed.resolved_model !== undefined ? { resolved_model: claimed.resolved_model } : {}),
      run_in_background: spec.run_in_background === true,
      error_message: errorMessage,
      ...(input.failure_kind === undefined ? {} : { failure_kind: input.failure_kind }),
    }
  }

  #recordSpawnFacts(taskId: string, handle: ManagedChildHandle): void {
    // The stamp rewrites the whole record, so it reads and writes under the record lock: sends mint input ids
    // into the same record (runners/input-effects.ts), and a stamp built from an unlocked read wrote a minted
    // effect_seq back to its old value (#10708). The child's route is read first, outside the lock.
    const effectiveModel = handle.effectiveModel?.()
    let live = false
    try {
      this.#options.store.mutate(taskId, (current) => {
        live = !isTerminalRecord(current)
        return live ? this.#withSpawnFacts(current, handle, effectiveModel) : current
      })
    } catch (error) {
      log("senpi-task manager could not record spawn facts", { taskId, error: String(error) })
    }
    if (live) void this.#steering.notifyStarted(taskId)
  }

  #withSpawnFacts(
    current: TaskRecord,
    handle: ManagedChildHandle,
    effectiveModel: ReturnType<NonNullable<ManagedChildHandle["effectiveModel"]>> | undefined,
  ): TaskRecord {
    const spawned = endFallbackHandoff(current)
    const withPid = recordSpawnedPid(spawned, handle.pid) ?? spawned
    const withRunner = recordSpawnedRunner(withPid, handle.kind, handle.hostSession) ?? withPid
    const withSession = recordSpawnedChildSession(withRunner, handle.sessionId) ?? withRunner
    const spawnSpec = handle.spawnSpec
    // A v1 spawn_spec persisted at spawn is authoritative: the rpc echo would rewrite it as the
    // legacy {cwd, extensions, member_env} shape, dropping the rebuild facts v1 carries.
    const specApplied: TaskRecord =
      spawnSpec === undefined || (current.spawn_spec !== undefined && isSpawnSpecV1(current.spawn_spec))
        ? withSession
        : {
            ...withSession,
            spawn_spec: {
              cwd: spawnSpec.cwd,
              ...(spawnSpec.extensions === undefined ? {} : { extensions: spawnSpec.extensions }),
              ...(spawnSpec.memberEnv === undefined ? {} : { member_env: spawnSpec.memberEnv }),
            },
          }
    // The record's effective route comes from the CHILD, never the plan (#9722): the runner read
    // the session's real model at start (in-process session.model, host get_state), and the
    // child's own assistant-message observations keep it current (subscribeEffectiveModel).
    return stampSpawnEffectiveModel(specApplied, effectiveModel)
  }

  // One child subscription feeds BOTH durable facts: the JSONL transcript log and the run-stats
  // tracker whose snapshot lands on the terminal record. Looked up per event so a revive can
  // swap in a fresh tracker without resubscribing.
  get #selfResumedPorts(): SelfResumedTurnPorts {
    return {
      store: this.#options.store,
      now: this.#now,
      liveHandle: (taskId) => this.#live.get(taskId)?.handle,
      liveModel: (taskId) => this.#live.get(taskId)?.model,
      tryLoad: (taskId) => this.#tryLoad(taskId) ?? null,
      waitForTerminal: (taskId) => this.waitFor(taskId),
      reserveForRevive: (taskId) => this.#reserveForRevive(taskId),
      trackOutcome: (taskId, handle, model, epoch) => this.#outcome.trackOutcome(taskId, handle, model, epoch),
      announce: (taskId) => this.#selfResumed.announce(taskId),
      ...(this.#options.ownerResumeFence === undefined ? {} : { ownerResumeFence: this.#options.ownerResumeFence }),
      markRefusedStop: (taskId, handle, disposition) => this.#refusedStops.mark(taskId, handle, disposition),
      stopRefusedRun: (taskId) => this.#refusedStops.attempt(taskId),
    }
  }

  selfResumeStopPending(taskId: string): boolean {
    return this.#refusedStops.pending(taskId)
  }

  #subscribeChildFacts(handle: ManagedChildHandle, taskId: string): () => void {
    const unsubscribe = subscribeChildFacts({
      handle,
      taskId,
      store: this.#options.store,
      now: this.#now,
      runStats: this.#runStats,
      fallbackExhaustions: this.#nativeFallbackExhaustions,
      reopen: () =>
        this.#continuedRuns.reopening(handle, reopenSelfResumedTurn(this.#selfResumedPorts, taskId, handle)),
      onMotion: () => this.#clearAwaitingInput(taskId),
      onLiveness: (status) => {
        if (status.state === "running") void this.#steering.notifyStarted(taskId)
      },
      onLivenessNotice: (record, status) => this.#options.onChildLiveness?.(record, status),
      // The engine hopped past a spent designated rung in-session: remember it like a failed turn (#11383).
      onUsageLimitHop: (provider, modelId, message) =>
        this.#limits.settle(taskId, provider, modelId, message, false, this.#tryLoad(taskId)?.notification.run_epoch),
      onExtensionEvent: (event) => {
        const record = this.#tryLoad(taskId)
        if (record != null && record.host_pid === this.#hostPid) this.#options.onChildExtensionEvent?.(event, record)
      },
    })
    return () => {
      unsubscribe()
      this.#continuedRuns.released(handle)
    }
  }

  async #tryRuntimeFallback(input: {
    readonly taskId: string
    readonly handle: ManagedChildHandle
    readonly model: string
    readonly epoch: number
    readonly outcome: Awaited<ReturnType<ManagedChildHandle["waitForOutcome"]>>
    readonly runStats: TaskRunStats | undefined
    readonly timestamp: string
  }): Promise<boolean> {
    if (input.outcome.status !== "error") return false
    const record = this.#tryLoad(input.taskId)
    const route = record?.resolved_model
    const run = { taskId: input.taskId, epoch: input.epoch, outcome: input.outcome, runStats: input.runStats }
    const probeTimedOut = recordRunLimit(this.#limits, run, route)
    if (this.workpools.ownsTask(input.taskId)) return false
    if (!(isChainWalkable(input.outcome, input.runStats) || probeTimedOut)) return false

    const candidates =
      record == null ? undefined : runtimeFallbackCandidates(record, input.outcome.failure.message, this.#limits)
    const nextModel = candidates?.remaining[0]
    const live = this.#live.get(input.taskId)
    const fallbackExhausted =
      record !== null &&
      candidates !== undefined &&
      nextModel === undefined &&
      live?.handle === input.handle &&
      (record.fallback_attempts?.length ?? 0) > 1 &&
      !this.#nativeFallbackExhaustions.has(input.handle)
    if (fallbackExhausted && record !== null) {
      this.#options.store.appendEvent(input.taskId, {
        type: "retry_fallback_exhausted",
        payload: {
          chain_key: record.requested_model?.display ?? record.fallback_attempts?.[0]?.display ?? record.model,
          last_error: input.outcome.failure.message,
        },
      })
    }
    if (
      record == null ||
      candidates === undefined ||
      nextModel === undefined ||
      live?.handle !== input.handle ||
      live.managedSpec === undefined ||
      live.runner === undefined
    ) {
      return false
    }
    const managedSpec = live.managedSpec
    const runner = live.runner

    // Committed BEFORE the failed rung's teardown can yield: while the daemon closes that session, a
    // reconciler must already see a handoff owned by this live pid, never a vanished session it could
    // reclaim as an orphan (the 2026-09-26 `omo -p` hang). Fenced on this outcome's epoch and owner.
    const handoff: { record?: TaskRecord; closed?: ChildIdentity; stopped?: boolean } = {}
    const failureMessage = input.outcome.failure.message
    this.#options.store.mutate(input.taskId, (fresh) => {
      if (fresh.notification.run_epoch !== input.epoch || fresh.host_pid !== record.host_pid) return fresh
      // A cancel or interrupt that landed first stands: its own teardown ends the failed rung.
      if (fresh.status !== "running") {
        handoff.stopped = true
        return fresh
      }
      handoff.closed = childIdentityOf(fresh)
      handoff.record = handOffToNextRung(withRefusal(fresh, refusalOf(fresh, failureMessage, input.timestamp)), {
        model: nextModel,
        remaining: candidates.remaining.slice(1),
        timestamp: input.timestamp,
      })
      return handoff.record
    })
    const nextRecord = handoff.record
    if (handoff.stopped === true) {
      // The stop is this run's terminal and its own teardown ends the child; the stop may already have
      // forgotten the live entry, so this run's lease and waiters are settled here, not by the caller.
      this.#releaseSlot(input.taskId, input.model, input.epoch)
      this.#settleWaiters(input.taskId)
      return true
    }
    if (nextRecord === undefined) {
      this.#retireLostRun(input.taskId, live, input.epoch)
      return false
    }
    const remainingModels = nextRecord.fallback_models ?? []
    const nextEpoch = nextRecord.notification.run_epoch

    // A rejection may carry any value, `undefined` included, so the outcome is tracked on its own.
    const teardown: { failed: boolean; error?: unknown } = { failed: false }
    this.#closingRungs.set(input.taskId, { epoch: input.epoch, handle: input.handle })
    try {
      await (this.#options.destruction ?? NOOP_DESTRUCTION).destroyResidentTask(input.taskId, "fallback_handoff")
    } catch (error) {
      teardown.failed = true
      teardown.error = error
    } finally {
      this.#closingRungs.delete(input.taskId)
    }

    // The failed rung may still be alive, so the next rung must not start beside it. End the handed-off
    // task instead of leaving it running behind this owner's pid fence with nothing to finish it, and
    // give the failed child a cleanup owner BEFORE its slot is freed.
    if (teardown.failed) {
      this.#failStrandedHandoff({
        taskId: input.taskId,
        epoch: nextEpoch,
        owner: record.host_pid,
        nextModel: nextModel.display,
        error: teardown.error,
      })
      live.unsubscribe()
      // A lifecycle revival may already have attached a newer run while this close was pending.
      if (this.#live.get(input.taskId) === live) this.#live.delete(input.taskId)
      const kept = this.#keepUnclosedChild({
        taskId: input.taskId,
        epoch: nextEpoch,
        handle: input.handle,
        identity: handoff.closed ?? {},
        error: teardown.error,
      })
      this.#releaseSlot(input.taskId, input.model, input.epoch)
      this.#settleWaiters(input.taskId)
      if (kept === "orphan") await this.#terminateOrphanedChild(input.taskId)
      return true
    }

    live.unsubscribe()
    if (this.#live.get(input.taskId) === live) this.#live.delete(input.taskId)
    this.#releaseSlot(input.taskId, input.model, input.epoch)
    this.#options.store.mutate(input.taskId, (fresh) => forgetClosedChild(fresh, nextRecord.fallback_closing_child))

    this.#options.store.appendEvent(input.taskId, {
      type: "task_model_fallback",
      payload: {
        from_model: record.model,
        to_model: nextModel.display,
        error_message: input.outcome.failure.message,
        ...(candidates.skipped.length === 0
          ? {}
          : { skipped_models: candidates.skipped.map((model) => model.display) }),
        ...(candidates.limit === undefined ? {} : { usage_limit: candidates.limit }),
      },
    })

    // A stop, a lifecycle revival or another owner may have moved the task while the failed rung
    // closed: the obsolete next rung is refused here, before it takes a slot.
    const current = this.#tryLoad(input.taskId)
    if (!ownsRun({ taskId: input.taskId, epoch: nextEpoch, owner: nextRecord.host_pid }, current)) {
      this.#settleWaiters(input.taskId)
      return true
    }

    const nextSpec: ManagedStartSpec = nextRungManagedSpec(managedSpec, nextModel, {
      requestedModel: record.requested_model,
      fallbackModels: remainingModels,
    })
    const launch = (): void => {
      if (candidates.limit === "ambiguous" && nextModel.provider === route?.provider) {
        this.#limits.beginProbe(input.taskId, nextModel.provider, failureMessage, nextEpoch)
      }
      void this.#launchRuntimeFallback({
        record: nextRecord,
        managedSpec: nextSpec,
        runner,
        model: nextModel.display,
      })
    }

    if (this.#concurrency.tryAcquire(nextModel.display, input.taskId, nextEpoch)) {
      launch()
    } else {
      this.#concurrency.enqueue(nextModel.display, input.taskId, nextEpoch, launch)
    }
    return true
  }

  /**
   * End a handoff whose failed rung could not be closed. One fenced write clears the marker only while
   * this owner still holds this epoch's handoff; the fail transition then applies only from `running`,
   * so a cancel or interrupt that landed first stands.
   */
  #failStrandedHandoff(input: StrandedHandoffFailure): void {
    failStrandedHandoff(this.#options.store, nowIso(this.#now), input)
  }

  /** A launch still owns its task only while the task runs on the same epoch under the same owner. */
  #ownsLaunch(context: LaunchContext, fresh: TaskRecord | null | undefined): fresh is TaskRecord {
    return ownsRun(launchRunOf(context.record), fresh)
  }

  /**
   * A child whose start resolved after its launch went stale (stopped, or moved to another epoch or
   * owner) is torn down, never attached. If its cleanup rejects it may still be alive, so it keeps a
   * cleanup owner instead of being forgotten.
   */
  async #discardStaleLaunch(context: LaunchContext, handle: ManagedChildHandle): Promise<void> {
    const taskId = context.record.task_id
    const epoch = context.record.notification.run_epoch
    const current = this.#tryLoad(taskId)
    try {
      if (current?.status === "cancelled" && current.notification.run_epoch === epoch) {
        // This run's own cancel: the destruction port tears the child down and records the disposal.
        this.#live.set(taskId, { handle, model: context.model, unsubscribe: () => undefined })
        await (this.#options.destruction ?? NOOP_DESTRUCTION).destroyResidentTask(taskId, "cancel")
      } else {
        await discardManagedHandle(handle)
      }
    } catch (error) {
      if (this.#live.get(taskId)?.handle === handle) this.#live.delete(taskId)
      const kept = this.#keepUnclosedChild({ taskId, epoch, handle, identity: childIdentityOf(handle), error })
      this.#releaseSlot(taskId, context.model, epoch)
      this.#settleWaiters(taskId)
      if (kept === "orphan") await this.#terminateOrphanedChild(taskId)
      return
    }
    this.#releaseSlot(taskId, context.model, epoch)
    this.#settleWaiters(taskId)
  }

  /**
   * A child whose cleanup rejected may still be alive, so it keeps an owner on the record its run ended
   * (a newer epoch belongs to another run and is never touched). A child reachable from outside this
   * process has its pid or daemon session written back for the orphan path (`"orphan"`). An in-process
   * child has neither, so it becomes a cleanup owner (`"resident"`): its record stays `resident`, the
   * lifecycle's eviction, idle reclaim, shutdown and TTL see it and retry its teardown, steering never
   * reaches it, and only a teardown that succeeds releases it.
   */
  #keepUnclosedChild(input: {
    readonly taskId: string
    readonly epoch: number
    readonly handle: ManagedChildHandle
    readonly identity: ChildIdentity
    readonly error: unknown
  }): "orphan" | "resident" | "unowned" {
    const { taskId, identity } = input
    log("senpi-task child cleanup rejected", {
      taskId,
      error: String(input.error),
      pid: identity.pid,
      session: identity.host_session?.session_path,
    })
    const external = hasChildIdentity(identity)
    // A newer run already owns the record, so it cannot carry this child; an in-process child, which
    // nothing outside this process can reach, still keeps this process as its cleanup owner.
    const current = this.#tryLoad(taskId)
    if (!external && current != null && current.notification.run_epoch > input.epoch) {
      if (!this.#cleanupOwners.has(taskId)) this.#holdForCleanup(taskId, input.handle)
      return "resident"
    }
    let owned = false
    this.#options.store.mutate(taskId, (fresh) => {
      if (!isTerminalRecord(fresh) || fresh.notification.run_epoch !== input.epoch) return fresh
      if (!external && this.#cleanupOwners.has(taskId)) return fresh
      owned = true
      if (!external) return fresh
      const { fallback_closing_child: _transferred, ...rest } = fresh
      return { ...rest, ...identity }
    })
    if (!owned) {
      this.#options.store.appendEvent(taskId, {
        type: "child_cleanup_failed",
        payload: {
          error_message: String(input.error),
          ...(identity.pid === undefined ? {} : { pid: identity.pid }),
          ...(identity.host_session === undefined ? {} : { session_path: identity.host_session.session_path }),
        },
      })
      return "unowned"
    }
    if (external) return "orphan"
    this.#holdForCleanup(taskId, input.handle)
    if (this.#tryLoad(taskId)?.residency_state !== "resident") {
      this.#options.store.transition(taskId, { type: "mark_resident", timestamp: nowIso(this.#now) })
    }
    return "resident"
  }

  #holdForCleanup(taskId: string, handle: ManagedChildHandle): void {
    this.#cleanupOwners.set(
      taskId,
      releaseOnDispose(handle, (owner) => {
        if (this.#cleanupOwners.get(taskId) === owner) this.#cleanupOwners.delete(taskId)
      }),
    )
  }

  /** The recorded child has no live handle here: the destruction port ends it by pid or session. */
  async #terminateOrphanedChild(taskId: string): Promise<void> {
    try {
      await (this.#options.destruction ?? NOOP_DESTRUCTION).destroyResidentTask(taskId, "reconcile_lost")
    } catch (error) {
      log("senpi-task orphaned child termination rejected", { taskId, error: String(error) })
    }
  }

  async #launchRuntimeFallback(context: LaunchContext): Promise<void> {
    this.#options.store.mutate(context.record.task_id, (fresh) => {
      if (fresh.start_queued === undefined) return fresh
      const { start_queued: _granted, ...rest } = fresh
      return rest
    })
    // Checked before anything starts: a cancel, an interrupt or another owner that moved the task while
    // this launch waited (for the old rung's close, or for capacity) must not get a child started.
    const epoch = context.record.notification.run_epoch
    if (!this.#ownsLaunch(context, this.#tryLoad(context.record.task_id))) {
      this.#limits.endProbe(context.record.task_id, epoch)
      this.#releaseSlot(context.record.task_id, context.model, context.record.notification.run_epoch)
      failOwnedRun(this.#options.store, launchRunOf(context.record), nowIso(this.#now), {
        errorMessage: "Runtime fallback launch aborted before the child could start.",
      })
      this.#settleWaiters(context.record.task_id)
      return
    }

    const request = createProbeRequestSignal(this.#now)
    const probing = this.#limits.probeOf(context.record.task_id, epoch) !== undefined
    let started: { readonly handle: ManagedChildHandle } | { readonly error: unknown }
    try {
      started = {
        handle: await context.runner.start(
          probing
            ? { ...context.managedSpec, onProviderRequest: request.started, probeProviderRequest: true }
            : context.managedSpec,
        ),
      }
    } catch (error) {
      started = { error }
    }
    // The start awaited: a cancel, interrupt or another owner may have moved the task meanwhile. Whichever way the start
    // settled, a run that is no longer this one's only ends its own probe: it records no limit evidence and a late child
    // of it is discarded, never attached.
    const owned = this.#ownsLaunch(context, this.#tryLoad(context.record.task_id))
    if (!owned) this.#limits.endProbe(context.record.task_id, epoch)
    if ("error" in started) {
      const { error } = started
      const run = { taskId: context.record.task_id, epoch }
      if (owned) recordProbeStartFailure(this.#limits, run, context.record.resolved_model, describeStartFailure(error))
      const advanced = this.#advanceStartFallback(context, error)
      if (advanced !== undefined) {
        if (advanced.kind === "retry") void this.#launchRuntimeFallback(advanced.context)
        if (advanced.kind === "stale") {
          this.#releaseSlot(context.record.task_id, context.model, context.record.notification.run_epoch)
          this.#settleWaiters(context.record.task_id)
        }
        return
      }
      this.#releaseSlot(context.record.task_id, context.model, context.record.notification.run_epoch)
      this.#recordStartFailure(context.record, error)
      this.#settleWaiters(context.record.task_id)
      return
    }

    const { handle } = started
    if (!owned) {
      await this.#discardStaleLaunch(context, handle)
      return
    }

    const unsubscribe = this.#subscribeChildFacts(handle, context.record.task_id)
    this.#live.set(context.record.task_id, {
      handle,
      model: context.model,
      unsubscribe,
      managedSpec: context.managedSpec,
      runner: context.runner,
    })
    this.#attachChildSubscribers(context.record.task_id, handle)
    this.#recordSpawnFacts(context.record.task_id, handle)
    void this.#isolation.stamp(context.record.task_id, handle)
    const taskId = context.record.task_id
    const probe = this.#limits.probeOf(taskId, epoch)
    this.#outcome.trackOutcome(
      taskId,
      handle,
      context.model,
      epoch,
      probe === undefined
        ? undefined
        : {
            turnId: `usage-limit-probe-${epoch}`,
            outcome: boundedProbeOutcome({
              handle,
              probe,
              model: context.model,
              subscribeRequest: request.subscribe,
              now: this.#now,
              timeoutMs: this.#options.limitProbeTimeoutMs ?? LIMIT_PROBE_TIMEOUT_MS,
              onAnswered: () => this.#limits.endProbe(taskId, epoch),
            }),
          },
    )
  }

  // A revived child is running again and SHOULD occupy a slot; re-acquire it and re-arm outcome
  // tracking under the new run_epoch so the eventual second completion releases the slot cleanly.
  #reserveForRevive(taskId: string): { readonly ok: false } | { readonly ok: true; commit(): void; release(): void } {
    const live = this.#live.get(taskId)
    const record = this.#tryLoad(taskId)
    if (live === undefined || record === null || record === undefined) return { ok: false }
    const epoch = nextRunEpoch(record)
    if (!this.#concurrency.tryAcquire(live.model, taskId, epoch)) return { ok: false }
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      this.#concurrency.releaseLease(taskId, epoch)
    }
    return {
      ok: true,
      release,
      commit: () => {
        this.#runStats.set(taskId, createRunStatsTracker(this.#now(), this.#now, epoch))
        this.#outcome.trackOutcome(taskId, live.handle, live.model, epoch)
      },
    }
  }

  #reserveForDetachedRevive(
    record: TaskRecord,
  ): { readonly ok: false } | { readonly ok: true; commit(): void; release(): void } {
    const epoch = nextRunEpoch(record)
    if (!this.#concurrency.tryAcquire(record.model, record.task_id, epoch)) return { ok: false }
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      this.#concurrency.releaseLease(record.task_id, epoch)
    }
    return {
      ok: true,
      release,
      commit: () => {
        const live = this.#live.get(record.task_id)
        if (live === undefined) {
          release()
          return
        }
        this.#runStats.set(record.task_id, createRunStatsTracker(this.#now(), this.#now, epoch))
        this.#outcome.trackOutcome(record.task_id, live.handle, live.model, epoch)
      },
    }
  }

  #reserveForReattach(record: TaskRecord): { readonly ok: false } | { readonly ok: true; release(): void } {
    if (isTerminalRecord(record)) return { ok: true, release: () => undefined }
    const epoch = nextRunEpoch(record)
    if (!this.#concurrency.tryAcquire(record.model, record.task_id, epoch)) return { ok: false }
    return { ok: true, release: () => this.#concurrency.releaseLease(record.task_id, epoch) }
  }

  #releaseSlot(taskId: string, _model: string, epoch: number): void {
    // Release once per (task, epoch). A stale re-release of an already-released epoch is a no-op;
    // a revived task's higher epoch supersedes the prior one so its later release still counts.
    // A lease an older run still holds is released even after a newer epoch was: runtime fallback can
    // finish closing an old rung after a revived run has already completed.
    const released = this.#released.get(taskId)
    if (released !== undefined && released >= epoch && this.#concurrency.leaseState(taskId, epoch) === undefined) return
    this.#released.set(taskId, Math.max(released ?? epoch, epoch))
    this.#concurrency.releaseLease(taskId, epoch)
  }

  // Another owner took this task over: drop only this process's copy of the run (subscription, live
  // entry, its own lease) and let go of the handle, which for a daemon session is a detach. The record
  // and the session are the winner's and stay untouched.
  #retireLostRun(taskId: string, live: LiveTask, epoch: number): void {
    live.unsubscribe()
    if (this.#live.get(taskId) === live) this.#live.delete(taskId)
    this.#releaseSlot(taskId, live.model, epoch)
    void releaseSupersededHandle(live.handle).catch((error: unknown) => {
      log("senpi-task superseded fallback handle release failed", { taskId, error: String(error) })
    })
  }

  #releaseSlotForTask(taskId: string): void {
    const live = this.#live.get(taskId)
    if (live === undefined) return
    const closing = this.#closingRungs.get(taskId)
    const epoch = closing?.handle === live.handle ? closing.epoch : (this.#tryLoad(taskId)?.notification.run_epoch ?? 0)
    this.#releaseSlot(taskId, live.model, epoch)
  }

  #removeCapacityWaiter(taskId: string): void {
    const record = this.#tryLoad(taskId)
    if (record === null || record === undefined) return
    this.#concurrency.remove(record.model, taskId)
  }

  // `terminal` overrides the store read for the one case where the on-disk record cannot be terminal:
  // the terminal write itself failed (#8050) and the tracker synthesized the record the waiters are owed.
  #settleWaiters(taskId: string, terminal?: TaskRecord): void {
    const record = terminal ?? this.#tryLoad(taskId)
    if (record === null || record === undefined || !isTerminalRecord(record)) return
    // Terminal = LRU-evictable (once its sends drain), so every session waiter re-probes (#8396).
    this.#residency.notify(record.parent_session_id)
    const waiters = this.#waiters.get(taskId)
    if (waiters === undefined) return
    const settling = waiters.splice(0)
    if (waiters.length === 0) this.#waiters.delete(taskId)
    for (const waiter of settling) {
      waiter.cleanup()
      waiter.resolve(record)
    }
  }

  #tryLoad(taskId: string): TaskRecord | null {
    try {
      return this.#options.store.load(taskId)
    } catch {
      return null
    }
  }
}

export function createTaskManager(options: TaskManagerImplOptions): ReattachingTaskManager {
  return new TaskManagerImpl(options)
}
