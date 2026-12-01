// The sync engine: one cycle for both directions (sync-design §5). Triggers - startup, an
// advertised head beyond the applied cursor, a 10 s poll while the event stream is down, a local
// commit after a 300 ms debounce - only request a cycle; cycles run one at a time. A cycle resumes any
// journaled work, receives outside the lock, captures and applies under it, then pushes outside it;
// a stale base receives first and retries. A step under the lock is bounded (lock-hold.ts, #16063): past the
// bound it is abandoned, the lock goes back, and no cycle starts until the abandoned step has ended.

import { claimAccount } from "./account-journal"
import { CycleLog } from "./cycle-log"
import { advance, applyVerified } from "./apply"
import type { EngineDeps } from "./engine-deps"
import { logCycleFailure, type SyncStage } from "./failure-cause"
import { batchBudget, heldShown, recordHeld } from "./held"
import { type EngineState, SyncJournal } from "./journal"
import { type CaptureHolds, capture } from "./local-capture"
import { holdBounded, type SyncLockHoldTimeoutError } from "./lock-hold"
import { pushCycle } from "./push-cycle"
import { receive } from "./receive"
import { failureKey, StatusTracker } from "./status-tracker"
import { StreamState } from "./stream-state"
import { EngineTimers } from "./engine-timers"
import type { CycleReport, EngineStatus } from "./engine-types"

export { CrashInjected, type EngineFault, INBOUND_POINTS, OUTBOUND_POINTS } from "./engine-deps"
export type { SyncFailure, SyncFailureKind } from "./failure"
export type { CycleReport, EngineStatus, Failing, HeldShown } from "./engine-types"

/** A cycle asked of an engine after stop(): it touches neither the repository nor the service. */
export class SyncEngineStoppedError extends Error {
  override readonly name = "SyncEngineStoppedError"
  constructor() {
    super("the sync engine is stopped; no cycle starts after stop()")
  }
}

export const POLL_MS = 10_000
export const LOCAL_DEBOUNCE_MS = 300
/** While the service's client floor refuses this build, no trigger starts a cycle; one recheck runs after this long (#14483). */
export const CLIENT_UPDATE_RECHECK_MS = 15 * 60_000

export class SyncEngine {
  readonly journal: SyncJournal
  cyclesRun = 0
  private loaded = false
  /** The step the running cycle is in, named by its failure (#13635). */
  private stage: SyncStage = "load"
  private running: Promise<CycleReport> | null = null
  /** A local commit, poll or startup request arrived while a cycle ran: it always gets its own cycle. */
  private rerun = false
  /**
   * A stream event arrived while a cycle ran. It reruns only when its head is still beyond what the finished
   * cycle applied, so the device's own pushed head echoed back by the per-user stream starts no extra cycle.
   */
  private rerunOnEvent = false
  /** Set by stop(): no new cycle starts after it, so close() can release the device lease safely. */
  private stopped = false
  private eventHead = 0
  private appliedMirror = 0
  /**
   * HEAD as the last SUCCESSFUL cycle captured it, read under the writer lock so no local commit lands between the
   * capture and the read. A stop compares it with HEAD to find a local commit no cycle has uploaded yet (#15646). A
   * cycle whose push failed never adopts its capture, so the commit it captured still counts as owed.
   */
  private capturedHead: string | null = null
  /** The HEAD the running cycle captured, adopted when it succeeds. */
  private nextCapturedHead: string | null = null
  private waiters: { readonly resolve: (report: CycleReport) => void; readonly reject: (error: unknown) => void }[] = []
  private unsubscribe: (() => void) | null = null
  private readonly timers: EngineTimers
  private readonly stream: StreamState
  private readonly tracker: StatusTracker
  private readonly cycleLog: CycleLog
  /** The next cycle settles a service freeze before it pushes: startup, a poll, a state event, or a stream event while frozen. */
  private settleNext = true
  /** The shown key of the items the last successful cycle held, mirrored for announcements. */
  private heldKey: string | null = null
  /** The held key the running cycle recorded, adopted when it succeeds. */
  private nextHeldKey: string | null = null
  /**
   * An offline gap, open until a refusal-free cycle closes it; `applied` adds up the memories the cycles since it
   * opened updated from received entries. A gap opens in exactly two cases, both read from what the engine records:
   * the engine starts over a journal that has synced before (`lastSyncedAt` is set, so no engine ran for this memory
   * since that sync: OmO was closed, or the computer was asleep or off), or the engine's own status shows this
   * device as offline (OFFLINE_SHOWN_AFTER_ATTEMPTS cycles in a row could not reach the service). A device's first
   * sync ever, failed cycles below that threshold and a dropped event stream (the engine polls instead) are not gaps.
   */
  private gap: { applied: number } | null = null
  /**
   * The timeout of a hold that ran out while its abandoned step is still running (#16063): every cycle fails with it
   * at once, without taking the lock, and the step's end requests the retry.
   */
  private stalled: SyncLockHoldTimeoutError | null = null

  constructor(private readonly deps: EngineDeps) {
    this.journal = new SyncJournal(deps.repo.gitDir)
    this.tracker = new StatusTracker(() => deps.clock.now())
    this.cycleLog = new CycleLog(deps.log)
    this.timers = new EngineTimers(deps.clock, () => this.stopped)
    this.stream = new StreamState(this.timers, deps.log, () => this.settleAndRequest("always"), POLL_MS)
  }

  state(): Promise<EngineState> {
    return this.journal.state()
  }

  /**
   * What a UI shows: a shown failure until a cycle succeeds, paused at a refused entry (carrying any
   * held items along), the items held out of the push (with the last successful sync) while any is, else the
   * last successful sync.
   */
  async status(): Promise<EngineStatus> {
    // Failing outranks paused on purpose: while no cycle completes nothing moves at all, and a paused refusal shows again after the first good cycle.
    const tracked = this.tracker.tracked()
    if (tracked !== null) return tracked
    const s = await this.journal.state()
    const held = s.held === null ? null : heldShown(s.held, batchBudget(this.deps).limit)
    // A refused entry is never hidden behind a held item (#12284 review L3); the pause carries the hold along.
    if (s.paused !== null)
      return { kind: "paused", seq: s.paused.seq, code: s.paused.code, ...(held === null ? {} : { held }) }
    if (held !== null) return { kind: "held", at: s.lastSyncedAt, held }
    if (s.lastSyncedAt === null) return { kind: "never_synced" }
    return {
      kind: "synced",
      at: s.lastSyncedAt,
      ...(s.updatedWhileOffline === null ? {} : { updatedWhileOffline: s.updatedWhileOffline }),
    }
  }

  start(): void {
    this.stopped = false
    this.unsubscribe = this.deps.transport.subscribe({
      onAdvanced: (head) => {
        this.eventHead = Math.max(this.eventHead, head)
        if (this.tracker.frozen !== null) this.settleNext = true
        if (head > this.appliedMirror) this.request("event")
      },
      onConnected: (connected, cause) => this.stream.changed(connected, cause),
      onStateChanged: () => {
        this.settleNext = true
        this.request()
      },
    })
    // A (re)start always tries once, even on a device a previous run saw floored (#14483 review L3).
    this.request("recheck")
  }

  /**
   * Stops the engine: no trigger starts a cycle after this, and a running cycle is awaited. With `flushLocal`, local
   * work no cycle has pushed yet - a commit whose debounce had not fired, a request made during the last cycle, or a
   * HEAD past the last capture (its watch event not delivered yet) - gets one final cycle first, so a session that
   * writes memory and ends at once still uploads it (#15646). A final cycle that fails leaves the work journaled for
   * the next start and says so.
   */
  async stop(options?: { readonly flushLocal?: boolean }): Promise<void> {
    this.unsubscribe?.()
    this.unsubscribe = null
    const requested = this.timers.armed("debounce") || this.rerun
    this.timers.cancelAll()
    this.stopped = true
    this.rerun = false
    this.rerunOnEvent = false
    while (this.running !== null) await this.running.catch(() => undefined)
    if (options?.flushLocal !== true || !(requested || (await this.localWorkOwed()))) return
    // The final cycle is stop()'s own, admitted past the stopped guard that refuses every later request (#15646).
    const uploaded = await this.admit().then(
      async () => !(await this.localWorkOwed()),
      () => false,
    )
    if (!uploaded)
      this.deps.log?.(
        "sync: local changes were not uploaded before sync stopped; they upload the next time sync starts on this device",
        "warn",
      )
  }

  /**
   * Local work no successful cycle has uploaded: ops still in the outbox (a capture whose push failed, a frozen or held
   * push), or a HEAD past the last successful capture. Before any cycle succeeded nothing is known to be uploaded. An
   * unreadable HEAD cannot prove the capture current, so it counts as moved.
   */
  private async localWorkOwed(): Promise<boolean> {
    if (this.capturedHead === null) return true
    const pending = await this.journal.pending()
    if (pending.items.length > 0 || pending.outgoing !== null) return true
    const head = await this.deps.repo.head().catch(() => null)
    return head !== this.capturedHead
  }

  notifyLocalCommit(): void {
    this.timers.arm("debounce", LOCAL_DEBOUNCE_MS, () => this.request())
  }

  /** The running cycle's outcome, or the next cycle's when none is running: its report, or its failure. */
  nextCycle(): Promise<CycleReport> {
    if (this.running !== null) return this.running
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
  }

  runCycle(): Promise<CycleReport> {
    // A cycle admitted before stop() still runs and stop() waits for it; one asked for after stop() is never admitted.
    if (this.stopped) return Promise.reject(new SyncEngineStoppedError())
    return this.admit()
  }

  /** Queues one cycle behind the running one: runCycle's body without its stopped guard, which stop() itself passes. */
  private admit(): Promise<CycleReport> {
    const previous = this.running ?? Promise.resolve(null)
    let keyAtStart: string | null = null
    const run = previous
      .catch(() => null)
      .then(() => {
        keyAtStart = this.statusKey()
        return this.cycle()
      })
    this.running = run
    const waiters = this.waiters.splice(0)
    void run.then(
      (report) => {
        this.tracker.succeeded()
        this.heldKey = this.nextHeldKey
        this.capturedHead = this.nextCapturedHead
        this.announceIfChanged(keyAtStart)
        for (const w of waiters) w.resolve(report)
        if (this.running === run) this.running = null
        const rerun = this.rerun || (this.rerunOnEvent && this.eventHead > this.appliedMirror)
        this.rerun = false
        this.rerunOnEvent = false
        if (rerun) this.request()
      },
      (error: unknown) => {
        const stage = this.stage
        const shownChanged = this.tracker.failed(error, stage)
        this.announceIfChanged(keyAtStart)
        if (this.tracker.serviceRefused()) this.tell(this.deps.onServiceRefused, "refusal")
        for (const w of waiters) w.reject(error)
        if (this.running === run) this.running = null
        // A request that arrived during the failed cycle still deserves its cycle: nothing it asked for was done.
        const rerun = this.rerun || this.rerunOnEvent
        this.rerun = false
        this.rerunOnEvent = false
        // A floored device waits for the paced recheck instead of rerunning (#14483).
        if (this.tracker.updateRequired()) this.recheckLater()
        else if (rerun) this.request()
        // Logged last, once the cycle is settled: nothing the log does can leave it running.
        logCycleFailure(this.deps.log, stage, error, shownChanged)
      },
    )
    return run
  }

  /** The shown failure or the freeze (the tracker's key), else the held items: a new held key changes the action too. */
  private statusKey(): string | null {
    return this.tracker.key() ?? this.heldKey
  }

  /** Tells the owner when the shown failure, the freeze or the held items appear, change or clear; a repeat of the same one is silent. */
  private announceIfChanged(before: string | null): void {
    if (this.statusKey() !== before) this.tell(this.deps.onStatusChange, "status")
  }

  /** Calls an owner's listener; one that throws is logged and never reaches the cycle. */
  private tell(listener: (() => void) | undefined, name: "status" | "refusal"): void {
    try {
      listener?.()
    } catch (error) {
      this.deps.log?.(
        `sync ${name} listener failed: ${error instanceof Error ? error.message : "a non-Error value was thrown"}`,
      )
    }
  }

  private request(trigger: "always" | "event" | "recheck" = "always"): void {
    if (this.stopped || (trigger !== "recheck" && this.tracker.updateRequired())) return
    if (this.running !== null) {
      if (trigger === "event") this.rerunOnEvent = true
      else this.rerun = true
      return
    }
    // runCycle logs and reports every failure itself.
    void this.runCycle().catch(() => undefined)
  }

  private recheckLater(): void {
    this.timers.arm("recheck", CLIENT_UPDATE_RECHECK_MS, () => this.settleAndRequest("recheck"))
  }

  /** A poll or a recheck: settle any service freeze first, then run a cycle. */
  private settleAndRequest(trigger: "always" | "recheck"): void {
    this.settleNext = true
    this.request(trigger)
  }

  /** Runs `work` under the memory-write lock for at most the hold bound, over fenced deps and journal (lock-hold.ts). */
  private underLock<T>(work: (deps: EngineDeps, journal: SyncJournal) => Promise<T>): Promise<T> {
    return this.deps.lock.withLock(() =>
      holdBounded(
        {
          deps: this.deps,
          journal: this.journal,
          stage: () => this.stage,
          abandoned: (error, settled) => {
            this.stalled = error
            void settled.then(() => {
              this.stalled = null
              this.deps.log?.(`sync: the stalled ${error.stage} step ended; sync retries`)
              this.request()
            })
          },
        },
        work,
      ),
    )
  }

  private async cycle(): Promise<CycleReport> {
    const { deps, journal } = this
    if (this.stalled !== null) {
      this.stage = this.stalled.stage
      throw this.stalled
    }
    this.stage = "load"
    const wasLoaded = this.loaded
    if (!this.loaded) {
      // The account goes first: an undecided or unproven claim fails the cycle before the item store is read (#15425).
      await claimAccount(deps, journal)
      await deps.store.load()
      if (await journal.claim(deps.store.peer(), deps.space, deps.legacySpace, deps.log)) await deps.store.load()
      if ((await journal.state()).lastSyncedAt !== null) this.gap = { applied: 0 }
      this.loaded = true
    }
    if (this.tracker.offline()) this.gap ??= { applied: 0 }
    const current = await journal.state()
    const eventHead = Math.max(this.eventHead, current.eventHead)
    // An unchanged event cursor is not written again: an idle poll costs no state write for it (#12393).
    const before = eventHead === current.eventHead ? current : await journal.updateState({ eventHead })
    let holds: CaptureHolds = { held: new Map(), withheld: new Set(), joining: new Set() }
    if (before.cycle !== null) {
      this.stage = "resume"
      const resumed = before.cycle
      await this.underLock(async (held, heldJournal) => {
        // A cycle resumed at merged re-renders its keys over the working files: capture any edit made
        // since the crash first, so it merges into the doc instead of being overwritten.
        if (resumed.stage === "merged") holds = await capture(held, heldJournal, resumed)
        await advance(held, heldJournal, resumed, notRenderedNow(holds))
      })
    }
    let applied = 0
    let memories = 0
    let refused = 0
    let snapshot: number | null = null
    const inbound = async (pull = true) => {
      this.stage = "receive"
      const got = pull ? await receive(deps, journal) : { refused: 0, snapshot: null }
      refused += got.refused
      snapshot = got.snapshot ?? snapshot
      this.stage = "capture"
      const done = await this.underLock(async (held, heldJournal) => {
        holds = await capture(held, heldJournal)
        this.stage = "apply"
        const appliedNow = await applyVerified(held, heldJournal, notRenderedNow(holds))
        // A joining file adopts the space's state in this same cycle, so its edit goes out with this push.
        if (holds.joining.size > 0) {
          this.stage = "capture"
          holds = await capture(held, heldJournal)
        }
        this.nextCapturedHead = await held.repo.head()
        return appliedNow
      })
      applied += done.batches
      memories += done.memories
      if (this.gap !== null) this.gap.applied += done.memories
    }
    // With the stream up and no head announced past the applied cursor there is nothing to pull: the push goes out at
    // once, and a batch that landed unannounced still comes in through the append's stale_base (#14476).
    await inbound(!(this.stream.up && wasLoaded && before.cycle === null && this.eventHead <= this.appliedMirror))
    const settleFirst = this.settleNext
    this.settleNext = false
    this.stage = "push"
    const pushedCycle = await pushCycle({
      deps,
      journal,
      inbound: async () => {
        await inbound()
        this.stage = "push"
      },
      sleep: (ms) => new Promise((resolve) => deps.clock.after(ms, resolve)),
      settleFirst,
      frozen: this.tracker.frozen,
      withheld: () => holds.withheld,
    })
    this.tracker.frozen = pushedCycle.frozen
    this.stage = "finish"
    const pushed = pushedCycle.pushed
    // The offline count describes the latest entries this device received: the cycle that closes a gap records what
    // the gap's cycles updated, entries received with no gap before them end an older count, and a cycle that
    // received nothing leaves it as it is (the cycle right after a start would otherwise erase it unread).
    const count =
      this.gap !== null ? { updatedWhileOffline: this.gap.applied } : memories > 0 ? { updatedWhileOffline: null } : {}
    const settled = refused === 0 ? { lastSyncedAt: deps.clock.now(), ...count } : {}
    // A refused entry was recorded in the state this cycle (receive.ts), so a hold is written with it.
    const heldKeys = await recordHeld(deps, journal, { holds, settled, wroteState: refused > 0 })
    if (refused === 0) this.gap = null
    const heldNow = (await journal.state()).held
    this.nextHeldKey = heldNow === null ? null : failureKey(heldShown(heldNow, batchBudget(deps).limit).failure)
    this.appliedMirror = (await journal.state()).applied
    this.cyclesRun += 1
    const rejectedItems = (await journal.state()).rejectedItems - before.rejectedItems
    return this.cycleLog.completed({ applied, refused, rejectedItems, pushed, snapshot, held: heldKeys })
  }
}

/** Keys whose render this cycle owes instead of landing: held edits, and files of keys the device is joining. */
const notRenderedNow = (holds: CaptureHolds): Set<string> => new Set([...holds.held.keys(), ...holds.joining])
