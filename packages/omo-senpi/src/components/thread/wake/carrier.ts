import { WAKE_LEASE_MS } from "../gateway/constants"
import type { IntakeAdmission } from "../gateway/intake-admission"
import type { GatewayStore } from "../gateway/store"
import type { RpcObject } from "@oh-my-opencode/senpi-task/rpc-socket-client"
import type { CarrierHostConnection } from "./carrier-connection"
import { settleClosedIntake } from "./closed-intake"
import { readEngineState, type EngineView } from "./engine-state"
import { WAKE_MEMORY_FLOOR_BYTES } from "./memory-headroom"
import { heldSinceLastProbe, sessionFileSize as fileSize, waitingSinceLastProbe } from "./held-session"
import { resolveWakeTarget, type WakeSessionKind } from "./session-target"
import { ledgerDevice } from "../delivery-ledger"
import type { HostEnsure } from "./host-ensure"
import { heldByThisStandaloneProcess } from "./session-holder"
import { holdKindsBlockWake } from "../gateway/session-wait-types"

/** A person's wait that arose after admission is closed after this long with only the carrier attached (A3.2.6). */
const PERSON_WAIT_CLOSE_MS = 30 * 60_000
/** How often a carrier renews its leases and sweeps (A3.1.3). */
const CARRIER_RENEW_MS = 20_000
// How long a finished-looking session refused for a queued delivery is kept for that delivery to run (#13708): a wake
// admitted during the restore starts within seconds; past this the delivery is taken as held and dropped as before.
const QUEUED_DELIVERY_GRACE_MS = 2 * 60_000

export type CarrierWakeOutcome =
  | { readonly kind: "open"; readonly session_id: string; readonly generation: number }
  | { readonly kind: "held" }
  | { readonly kind: "waiting" }
  | { readonly kind: "wake_limit_reached" }
  | { readonly kind: "gone" }
  | { readonly kind: "ambiguous"; readonly session_paths: readonly string[] }
  | { readonly kind: "not_wakeable"; readonly session_kind: Exclude<WakeSessionKind, "interactive"> }
  /** The host's measured memory headroom is below the floor; the row stays requested and the sweep retries it. */
  | { readonly kind: "host_memory_pressure"; readonly available_bytes: number; readonly floor_bytes: number }
  | { readonly kind: "not_yet"; readonly next_attempt_at: number }
  | { readonly kind: "busy"; readonly code: string }
  | { readonly kind: "deferred"; readonly attempts: number }
  | { readonly kind: "failed"; readonly attempts: number }
  /** No queued row of this session may be opened under the switches as they read now (A7.2.3); the row waits. */
  | { readonly kind: "switched_off" }
  /** The session holds no queued row at all, so there is nothing to open for; the record is ended (A3.1.6). */
  | { readonly kind: "nothing_queued" }
  /** The thread is retired (`retired.ts`): nothing opens, and its rows are refused. */
  | { readonly kind: "retired" }

export type CarrierEvaluation =
  | { readonly kind: "released" }
  | { readonly kind: "kept"; readonly reason: "working" }
  | { readonly kind: "handed_over" }
  | { readonly kind: "close_failed"; readonly code: string }
  | { readonly kind: "waiting"; readonly since: number }
  | { readonly kind: "closed_waiting" }
  | { readonly kind: "held" }
  | { readonly kind: "lost_lease" }
  | { readonly kind: "not_carried" }

export type CarrierEvent = {
  readonly kind: "evaluated"
  readonly durable_id: string
  readonly outcome: CarrierEvaluation
}

export type CarrierOptions = {
  readonly store: GatewayStore
  readonly sessionsDirectory: string
  readonly ensureHost: HostEnsure
  readonly connect: () => Promise<CarrierHostConnection>
  /** `session_wake.wake_limit`; 0 means no bound (A3.5.3). */
  readonly wakeLimit?: () => number
  /**
   * `session_wake.same_device`, read at the moment of the open for the TARGET session's cwd (its project's
   * configuration); the caller passes the resolved setting (on by default).
   */
  readonly sameDevice?: (cwd: string) => boolean
  /** The gate for a row from another device: production allows it while this process's delivery consumer serves. */
  readonly remoteWake?: () => boolean
  /**
   * The device service's answer to whether a row's sender is still admitted (5.6), asked at the moment of every open
   * of a row from another device (#13456's noted follow-up): `unknown` and `refused` fail closed, so a sender that
   * lost admission between the accept check and the retry or lease takeover starts nothing.
   */
  readonly admitIntake?: (device: string) => Promise<IntakeAdmission>
  /**
   * The host's memory headroom in bytes (`memory-headroom.ts` `readHostMemoryHeadroom` in production), read before a
   * row is started: the only admission a wake has is real capacity, never a count. Undefined (no reading, or no probe)
   * never defers a wake.
   */
  readonly memoryHeadroom?: () => number | undefined
  /** The headroom a wake needs (`readWakeMemoryFloor` in production); `WAKE_MEMORY_FLOOR_BYTES` when absent. */
  readonly memoryFloor?: () => number
  /**
   * True while this process is a standalone terminal whose control endpoint for `durableId` is registering or
   * registered. The carrier then still verifies the session's holder records name this process before it leaves the
   * wake to this process's own drain.
   */
  readonly foregroundHolder?: (durableId: string) => boolean
  readonly schedule: (run: () => void, ms: number) => () => void
  readonly onEvent?: (event: CarrierEvent) => void
  /** A wake, takeover or look the carrier tends by itself threw; the row stays and the next sweep tries it again. */
  readonly onError?: (error: unknown) => void
}

export type Carrier = {
  readonly wake: (durableId: string) => Promise<CarrierWakeOutcome>
  readonly evaluate: (durableId: string) => Promise<CarrierEvaluation>
  /** Starts requested rows that are due and takes over rows whose lease ran out (A3.1.3). */
  readonly sweep: () => Promise<void>
  readonly stop: () => Promise<void>
}

type Carried = {
  readonly durableId: string
  readonly connection: CarrierHostConnection
  readonly sessionId: string
  generation: number
  readonly off: () => void
  /** When the release was first refused for a delivery since the session last worked or was refused otherwise (#13708). */
  deliveryRefusedSince?: number
}

const HELD_ELSEWHERE = new Set(["session_held", "session_path_in_use"])
const DEFINITIVE = new Set(["invalid_path", "unknown_session"])

function codeOf(frame: RpcObject): string {
  if (typeof frame.errorCode === "string") return frame.errorCode
  return typeof frame.error === "string" ? (frame.error.split(":")[0] ?? frame.error).trim() : "unknown"
}

function dataOf(frame: RpcObject): Record<string, unknown> {
  const data = frame.data
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {}
}

function busyList(frame: RpcObject): readonly string[] {
  const busy = (frame.errorData as { readonly busy?: unknown } | undefined)?.busy
  return Array.isArray(busy) ? busy.map(String) : []
}

/**
 * The carrier of woken sessions in one engine process (#13037 A3.1.3-A3.1.8, A3.2). Each carried session has its own kept
 * connection, the session's only attachment from this process. It lifts the opening gate and sends the engine's `wake`;
 * when the session is finished it hands it back with a quiet `release_session { reason: "takeover" }` and never sends
 * that release while background work is pending. A person's attached client takes the session over. A wait for a person
 * that arose after admission is closed after 30 minutes. A held session is not run, its state is stored, and it is not
 * woken again until its file changes.
 */
export function createCarrier(options: CarrierOptions): Carrier {
  const { store } = options
  const carried = new Map<string, Carried>()
  const chains = new Map<string, Promise<unknown>>()
  const emit = options.onEvent ?? (() => undefined)
  const report = (error: unknown): void => options.onError?.(error)
  let stopped = false
  let cancelTimer: (() => void) | undefined

  const serial = <T>(durableId: string, work: () => Promise<T>): Promise<T> => {
    const previous = chains.get(durableId) ?? Promise.resolve()
    const next = previous.then(work, work)
    const tail = next.catch(() => undefined)
    chains.set(durableId, tail)
    void tail.finally(() => {
      if (chains.get(durableId) === tail) chains.delete(durableId)
    })
    return next
  }

  const forget = (entry: Carried): void => {
    entry.off()
    entry.connection.close()
    carried.delete(entry.durableId)
  }

  const releaseOwn = async (entry: Carried): Promise<void> => {
    await entry.connection.request({ type: "release_attachment", sessionId: entry.sessionId }).catch(() => undefined)
  }

  /** #15279: the person's wait it declined for, so a sender's answer can name what its delivery waits behind. */
  const recordPersonWait = async (durableId: string, sessionFile: string, view: EngineView): Promise<void> => {
    await store.sessionWait.write({
      durable_id: durableId,
      wait: "waiting",
      hold_kinds: view.personWaitKinds,
      file_size: fileSize(sessionFile),
    })
  }

  const recordHeld = async (durableId: string, sessionFile: string, view: EngineView): Promise<void> => {
    await store.sessionWait.write({
      durable_id: durableId,
      wait: "held",
      hold_kinds: view.holdKinds.length > 0 ? view.holdKinds : ["paused"],
      file_size: fileSize(sessionFile),
    })
  }

  /**
   * The quiet hand-back (A3.2.4). On a held session a refusal naming a held delivery is retried once with interrupt,
   * which drops it. A finished session refused for a delivery has one queued to run (a wake admitted while the engine
   * was still restoring it): it is kept, not interrupted, since an interrupt parks that delivery for a person's turn,
   * for up to QUEUED_DELIVERY_GRACE_MS; a delivery still refused after that is held, and the interrupt drops it.
   */
  const quietRelease = async (
    entry: Carried,
    dropHeldDelivery = true,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string; readonly forDelivery?: true }> => {
    const first = await entry.connection.request({
      type: "release_session",
      sessionId: entry.sessionId,
      reason: "takeover",
    })
    if (first.success === true) return { ok: true }
    const forDelivery = codeOf(first) === "turn_active" && busyList(first).includes("delivery")
    if (!dropHeldDelivery && forDelivery) return { ok: false, code: "turn_active", forDelivery: true }
    if (forDelivery) {
      const second = await entry.connection.request({
        type: "release_session",
        sessionId: entry.sessionId,
        reason: "takeover",
        interrupt: true,
      })
      if (second.success === true) return { ok: true }
      return { ok: false, code: codeOf(second) }
    }
    return { ok: false, code: codeOf(first) }
  }

  const attachedOthers = async (entry: Carried): Promise<boolean> => {
    const listed = await entry.connection.request({ type: "list_sessions", observe: true })
    const sessions = dataOf(listed).sessions
    if (!Array.isArray(sessions)) return false
    const row = sessions.find(
      (session) => (session as { readonly sessionId?: unknown }).sessionId === entry.sessionId,
    ) as { readonly attachments?: unknown } | undefined
    return Number(row?.attachments ?? 0) > 1
  }

  const evaluateNow = async (durableId: string): Promise<CarrierEvaluation> => {
    const entry = carried.get(durableId)
    if (entry === undefined) return { kind: "not_carried" }
    const renewed = await store.woken.renew({ durable_id: durableId, generation: entry.generation })
    if (renewed.kind === "lost_lease") {
      await releaseOwn(entry)
      forget(entry)
      return { kind: "lost_lease" }
    }
    const fence = { durable_id: durableId, generation: entry.generation }
    if (await attachedOthers(entry)) {
      await releaseOwn(entry)
      await store.woken.end(fence)
      await store.woken.resetCount({ durable_id: durableId })
      forget(entry)
      return { kind: "handed_over" }
    }
    const state = await entry.connection.request({ type: "get_state", sessionId: entry.sessionId })
    const view = readEngineState(dataOf(state))
    if (view.held) {
      // A hold that the engine releases when a delivery is admitted (unattended, closing, host-drain) does not block wake.
      // If another hold kind exists, refuse with held.
      if (holdKindsBlockWake(view.holdKinds)) {
        await quietRelease(entry)
        await recordHeld(durableId, renewed.row.session_file, view)
        await store.woken.end(fence)
        forget(entry)
        return { kind: "held" }
      }
      // Non-blocking hold: the hold stays in the engine until a delivery runs and releases it.
      // Don't end the fence - let the code fall through to clear sessionWait, countWake, setState "open", wake.
    }
    if (view.waitingForPerson) {
      const recorded = await store.woken.recordWaiting(fence)
      if (recorded.kind === "lost_lease") return { kind: "lost_lease" }
      const since = recorded.row.first_waiting_at ?? store.now()
      if (store.now() - since < PERSON_WAIT_CLOSE_MS) return { kind: "waiting", since }
      const fresh = readEngineState(
        dataOf(await entry.connection.request({ type: "get_state", sessionId: entry.sessionId })),
      )
      if (!fresh.waitingForPerson) return { kind: "kept", reason: "working" }
      await entry.connection.request({ type: "close_session", sessionId: entry.sessionId })
      await recordPersonWait(durableId, renewed.row.session_file, fresh)
      // #15290: the queued rows are woken for again once the person's wait clears.
      await store.woken.waitForPerson(fence)
      forget(entry)
      return { kind: "closed_waiting" }
    }
    if (renewed.row.first_waiting_at !== null) await store.woken.clearWaiting(fence)
    if (!view.finished) {
      // Working again: a later refusal for a delivery gets its own full grace (#13709 review M1).
      entry.deliveryRefusedSince = undefined
      return { kind: "kept", reason: "working" }
    }
    const refusedSince = entry.deliveryRefusedSince
    const graceOver = refusedSince !== undefined && store.now() - refusedSince >= QUEUED_DELIVERY_GRACE_MS
    const released = await quietRelease(entry, graceOver)
    if (!released.ok && released.forDelivery === true) entry.deliveryRefusedSince ??= store.now()
    else entry.deliveryRefusedSince = undefined
    if (!released.ok) {
      if (released.code === "turn_active" || released.code === "session_busy")
        return { kind: "kept", reason: "working" }
      if (released.code === "attached") {
        await releaseOwn(entry)
        await store.woken.end(fence)
        await store.woken.resetCount({ durable_id: durableId })
        forget(entry)
        return { kind: "handed_over" }
      }
      await store.woken.end(fence)
      forget(entry)
      return { kind: "close_failed", code: released.code }
    }
    await entry.connection.request({ type: "detach_connection" }).catch(() => undefined)
    await store.woken.end(fence)
    forget(entry)
    return { kind: "released" }
  }

  const evaluate = (durableId: string): Promise<CarrierEvaluation> =>
    serial(durableId, async () => {
      const outcome = await evaluateNow(durableId)
      emit({ kind: "evaluated", durable_id: durableId, outcome })
      return outcome
    })

  const carry = (durableId: string, connection: CarrierHostConnection, sessionId: string, generation: number) => {
    const off = connection.onEvent((frame) => {
      if (frame.type === "session_lifecycle" && frame.sessionId === sessionId) void evaluate(durableId).catch(report)
    })
    const entry: Carried = { durableId, connection, sessionId, generation, off }
    carried.set(durableId, entry)
    void connection.closed.then(() => {
      if (carried.get(durableId) === entry) carried.delete(durableId)
    })
    return entry
  }

  const open = async (
    path: string,
    cwd: string,
  ): Promise<
    | {
        readonly kind: "opened"
        readonly connection: CarrierHostConnection
        readonly sessionId: string
        readonly attached: boolean
        readonly view: EngineView
      }
    | { readonly kind: "refused"; readonly code: string }
    | { readonly kind: "unreachable" }
  > => {
    let connection: CarrierHostConnection
    try {
      await options.ensureHost()
      connection = await options.connect()
    } catch {
      return { kind: "unreachable" }
    }
    const reply = await connection
      .request({ type: "open_session", sessionPath: path, cwd, retain_on_disconnect: true })
      .catch(() => undefined)
    if (reply === undefined) {
      connection.close()
      return { kind: "unreachable" }
    }
    if (reply.success !== true) {
      connection.close()
      return { kind: "refused", code: codeOf(reply) }
    }
    const data = dataOf(reply)
    return {
      kind: "opened",
      connection,
      sessionId: String(data.sessionId),
      attached: data.attached === true,
      view: readEngineState(data.state),
    }
  }

  /**
   * This process holds the session itself as a standalone terminal and its control endpoint is registering or
   * registered for the durable id. Its own drain receives the queued rows, so a carrier wake must not take an
   * opening lease for it: that lease would only start a host for a session the engine refuses as held (#17475)
   * and gate that same drain (A3.1.5), splitting one recovery across turns.
   */
  const selfHeldForeground = (
    durableId: string,
    target: { readonly session_path: string; readonly cwd: string },
  ): boolean =>
    options.foregroundHolder?.(durableId) === true &&
    heldByThisStandaloneProcess({ durableId, sessionPath: target.session_path, cwd: target.cwd })

  const wakeNow = async (durableId: string): Promise<CarrierWakeOutcome> => {
    if (carried.has(durableId)) {
      const entry = carried.get(durableId)
      return { kind: "open", session_id: entry?.sessionId ?? "", generation: entry?.generation ?? 0 }
    }
    const target = resolveWakeTarget(options.sessionsDirectory, durableId)
    if (target.kind === "gone" || target.kind === "ambiguous") return target
    if (target.session_kind !== "interactive") return { kind: "not_wakeable", session_kind: target.session_kind }
    if (target.retired !== undefined) {
      await settleClosedIntake(store, durableId, target.closed_at, target.retired.retired_at)
      const record = (await store.woken.list()).find((row) => row.durable_id === durableId)
      if (record?.state === "requested")
        await store.woken.end({ durable_id: durableId, generation: record.generation, requested: true })
      return { kind: "retired" }
    }
    const wait = await store.sessionWait.read({ durable_id: durableId })
    if (heldSinceLastProbe(wait, target.session_path)) return { kind: "held" }
    const allowance = await openAllowance(durableId, target)
    if (allowance !== "open") {
      if (allowance === "nothing_queued") {
        // Only a record that is still `requested` is ended, compared on its generation: another carrier's record that
        // is being opened or is open keeps its lease, so that carrier still closes the session it carries.
        const record = (await store.woken.list()).find((row) => row.durable_id === durableId)
        if (record === undefined) return { kind: "nothing_queued" }
        if (record.state !== "requested") return { kind: "busy", code: "wake_in_progress" }
        const ended = await store.woken.end({ durable_id: durableId, generation: record.generation, requested: true })
        return ended.kind === "ended" ? { kind: "nothing_queued" } : { kind: "busy", code: "wake_in_progress" }
      }
      await store.woken.request({ durable_id: durableId, session_file: target.session_path })
      return { kind: "switched_off" }
    }
    // Leave this process's own foreground session to its control-endpoint drain: the durable request stays
    // requested, and the wake after the drain admits the rows finds nothing queued and ends it (#17475).
    if (selfHeldForeground(durableId, target)) return { kind: "busy", code: "foreground_holder" }
    if (waitingSinceLastProbe(wait, target.session_path, store.now(), PERSON_WAIT_CLOSE_MS)) {
      // #15290: still waiting for the person; the row stays requested and the sweep looks again at its next re-check.
      const { row } = await store.woken.request({ durable_id: durableId, session_file: target.session_path })
      if (row.state === "requested" && (row.next_attempt_at === null || row.next_attempt_at <= store.now()))
        await store.woken.waitForPerson({ durable_id: durableId, generation: row.generation, requested: true })
      return { kind: "waiting" }
    }
    const limit = options.wakeLimit?.() ?? 0
    if (limit > 0 && (await store.woken.wakeCount({ durable_id: durableId })) >= limit)
      return { kind: "wake_limit_reached" }

    await store.woken.request({ durable_id: durableId, session_file: target.session_path })
    // Read outside the store's transaction: a short host defers the wake with its row requested (the send keeps
    // answering waiting on the wake), and the sweep starts it once the headroom is back.
    const available = options.memoryHeadroom?.()
    const floor = available === undefined ? undefined : (options.memoryFloor?.() ?? WAKE_MEMORY_FLOOR_BYTES)
    if (available !== undefined && floor !== undefined && available < floor)
      return { kind: "host_memory_pressure", available_bytes: available, floor_bytes: floor }
    const started = await store.woken.start({ durable_id: durableId })
    if (started.kind === "not_yet") return started
    if (started.kind !== "started") return { kind: "busy", code: "wake_in_progress" }
    return await finishOpening(durableId, started.row.generation, target.session_path, target.cwd)
  }

  // Taking over an unfinished open changes its owner, not the gate the receiver is waiting on.
  const finishOpening = async (
    durableId: string,
    generation: number,
    sessionPath: string,
    cwd: string,
  ): Promise<CarrierWakeOutcome> => {
    const fence = { durable_id: durableId, generation }
    const opened = await open(sessionPath, cwd)
    if (opened.kind !== "opened") {
      if (opened.kind === "refused" && (HELD_ELSEWHERE.has(opened.code) || DEFINITIVE.has(opened.code))) {
        await store.woken.end(fence)
        return DEFINITIVE.has(opened.code) ? { kind: "gone" } : { kind: "busy", code: opened.code }
      }
      const retry = await store.woken.retryLater(fence)
      if (retry.kind === "failed") return { kind: "failed", attempts: retry.attempts }
      if (retry.kind === "lost_lease") return { kind: "busy", code: "wake_in_progress" }
      return { kind: "deferred", attempts: retry.row.attempts }
    }
    const entry = carry(durableId, opened.connection, opened.sessionId, generation)
    // The host call can outlast the lease. Check ownership before changing wait state or wake counts.
    if ((await store.woken.renew(fence)).kind === "lost_lease") {
      await releaseOwn(entry)
      forget(entry)
      return { kind: "busy", code: "wake_in_progress" }
    }
    if (opened.view.held) {
      // A hold that the engine releases when a delivery is admitted (unattended, closing, host-drain) does not block wake.
      // In that case, don't refuse to open - let the queued message run and lift the hold.
      if (holdKindsBlockWake(opened.view.holdKinds)) {
        if (opened.attached) await releaseOwn(entry)
        else await quietRelease(entry)
        await recordHeld(durableId, sessionPath, opened.view)
        await store.woken.end(fence)
        forget(entry)
        return { kind: "held" }
      }
      // Non-blocking hold: let the wake proceed to open and run. The hold stays in the engine
      // until the queued delivery runs and releases it. Fall through to the existing path.
    }
    // Existing fall-through path:
    await store.sessionWait.clear({ durable_id: durableId })
    await store.woken.countWake({ durable_id: durableId, human_input_revision: opened.view.humanInputRevision })
    const lifted = await store.woken.setState({ ...fence, state: "open" })
    if (lifted.kind === "lost_lease") {
      await releaseOwn(entry)
      forget(entry)
      return { kind: "busy", code: "wake_in_progress" }
    }
    await entry.connection.request({ type: "wake", sessionId: opened.sessionId }).catch(() => undefined)
    forget(entry)
    return { kind: "open", session_id: opened.sessionId, generation: entry.generation }

    if (opened.view.waitingForPerson) {
      await recordPersonWait(durableId, sessionPath, opened.view)
      await releaseOwn(entry)
      // #15290: the row stays requested for a re-check, so the sweep wakes the session once the person's wait clears;
      // nothing else (no sweep over woken rows, no new intake, no restart) would wake it for the rows already queued.
      await store.woken.waitForPerson(fence)
      forget(entry)
      return { kind: "waiting" }
    }
    await store.sessionWait.clear({ durable_id: durableId })
    await store.woken.countWake({ durable_id: durableId, human_input_revision: opened.view.humanInputRevision })
    const lifted = await store.woken.setState({ ...fence, state: "open" })
    if (lifted.kind === "lost_lease") {
      await releaseOwn(entry)
      forget(entry)
      return { kind: "busy", code: "wake_in_progress" }
    }
    await entry.connection.request({ type: "wake", sessionId: entry.sessionId }).catch(() => undefined)
    return { kind: "open", session_id: entry.sessionId, generation: entry.generation }
  }

  const takeOver = async (durableId: string): Promise<void> => {
    const taken = await store.woken.takeOver({ durable_id: durableId })
    if (taken.kind !== "taken_over") return
    const target = resolveWakeTarget(options.sessionsDirectory, durableId)
    // The same refusals a wake makes: a session that is gone, ambiguous, or no longer interactive is not reopened.
    if (target.kind !== "found" || target.session_kind !== "interactive" || target.retired !== undefined) {
      await store.woken.end({ durable_id: durableId, generation: taken.row.generation })
      return
    }
    // A takeover opens only what a wake would open (the switches and the sender's admission included); with nothing
    // to open for, or a row that no longer allows it, the record ends and the queued rows wait for the next wake.
    const allowance = await openAllowance(durableId, target)
    if (allowance !== "open") {
      await store.woken.end({ durable_id: durableId, generation: taken.row.generation })
      return
    }
    // The expired lease belonged to a dead carrier for this process's own foreground session: end it so the store
    // republishes the session's queued inbox markers to its drain, and open nothing (#17475).
    if (selfHeldForeground(durableId, target)) {
      await store.woken.end({ durable_id: durableId, generation: taken.row.generation })
      return
    }
    if (taken.row.state === "opening") {
      await finishOpening(durableId, taken.row.generation, target.session_path, target.cwd)
      return
    }
    const opened = await open(target.session_path, target.cwd)
    if (opened.kind !== "opened") return
    carry(durableId, opened.connection, opened.sessionId, taken.row.generation)
    // Already inside this session's serial chain: evaluate directly, never through `evaluate`, which would wait on itself.
    const outcome = await evaluateNow(durableId)
    emit({ kind: "evaluated", durable_id: durableId, outcome })
  }

  /**
   * The one rule of A7.2.3 (A7R-10), the reviewer's LOW and A7's row-from-another-device rule in one place: a carrier
   * opens a session only when the session holds a queued row whose own switch allows the open. A row from another
   * device (it carries the intake's ledger id) reads the wake the consumer was told and its sender's admission NOW,
   * failing closed when the answer is unknown or refused (#13456's noted follow-up); a same-device row reads
   * `session_wake.same_device` for the TARGET session's cwd. All are read here, at the moment of the open. A row queued
   * before the session was closed on request is settled `target_closed` first and opens nothing (#14273).
   *
   * A row a runtime took and then exited holding (a host that ended mid-drain) is let go first, through the store's
   * reconcile with no runtime of this carrier: queued again while its TTL lasts, applied when the transcript holds it,
   * expired past its TTL. Only the session's own drain would let it go otherwise, and that drain runs only once
   * something opens the session, so the delivery would wait for the next send (#15674). A claim a live runtime holds is
   * left alone.
   */
  const letGoDeadClaims = async (durableId: string, sessionPath: string | null): Promise<void> => {
    await store.reconcile({
      now: store.now(),
      target_durable_id: durableId,
      self: null,
      ledger: { pending: [], emitted: [] },
      session_path: sessionPath,
    })
  }

  /**
   * A claim its runtime died holding past its TTL, for a session nothing opens (#14558): the same reconcile a wake runs
   * before it opens settles it applied when the transcript holds it and refused `expired` otherwise, without opening the
   * session. A session file that is gone or ambiguous has no one transcript to read, so its rows settle expired.
   */
  const settleExpiredClaims = async (durableId: string): Promise<void> => {
    const target = resolveWakeTarget(options.sessionsDirectory, durableId)
    await letGoDeadClaims(durableId, target.kind === "found" ? target.session_path : null)
  }

  const openAllowance = async (
    durableId: string,
    target: {
      readonly cwd: string
      readonly session_path: string
      readonly closed_at?: number
      readonly retired?: { readonly retired_at: number }
    },
  ): Promise<"open" | "switched_off" | "nothing_queued"> => {
    await letGoDeadClaims(durableId, target.session_path)
    const sameDevice = options.sameDevice?.(target.cwd) ?? false
    const remoteWake = options.remoteWake?.() ?? false
    let queued = false
    for (const row of await settleClosedIntake(store, durableId, target.closed_at, target.retired?.retired_at)) {
      queued = true
      if (typeof row.ledger_id !== "string") {
        if (sameDevice) return "open"
        continue
      }
      if (!remoteWake) continue
      const device = ledgerDevice(row.ledger_id)
      if (device === undefined) continue
      if (options.admitIntake === undefined) return "open"
      const admission = await options.admitIntake(device).catch((): IntakeAdmission => "unknown")
      if (admission === "admitted") return "open"
    }
    return queued ? "switched_off" : "nothing_queued"
  }

  const sweep = async (): Promise<void> => {
    await sweepNow()
  }

  /** Whether the timer still has work to tend: a woken row, a carried session, or a claimed delivery (A3.1.4, #14558). */
  const sweepNow = async (): Promise<boolean> => {
    if (stopped) return false
    const now = store.now()
    const rows = await store.woken.list()
    for (const row of rows) {
      if (carried.has(row.durable_id)) {
        await evaluate(row.durable_id).catch(report)
        continue
      }
      if (row.state === "requested") {
        if (row.next_attempt_at === null || row.next_attempt_at <= now)
          await serial(row.durable_id, () => wakeNow(row.durable_id)).catch(report)
        continue
      }
      if (row.lease_expires_at !== null && row.lease_expires_at <= now)
        await serial(row.durable_id, () => takeOver(row.durable_id)).catch(report)
    }
    const claims = await store.openClaims()
    for (const durableId of claims.expired_targets)
      await serial(durableId, () => settleExpiredClaims(durableId)).catch(report)
    return rows.length > 0 || carried.size > 0 || claims.open
  }

  let timerArmed = false
  const arm = (): void => {
    if (stopped || timerArmed) return
    timerArmed = true
    cancelTimer = options.schedule(
      () => {
        timerArmed = false
        void sweepNow().then(
          (hasWork) => {
            if (hasWork) arm()
          },
          // A sweep that threw still had work to tend: the timer stays armed for the next tick (A3.1.4).
          (error: unknown) => {
            report(error)
            arm()
          },
        )
      },
      Math.min(CARRIER_RENEW_MS, WAKE_LEASE_MS / 3),
    )
  }

  // A3.1.4: every carrier runs a sweep when it starts, so rows a dead process left requested and leases that ran
  // out are taken over by the successor without a wake of its own, and claims a dead runtime left are settled at their
  // TTL (#14558). With no woken row and no claim there is no timer: the reads that decided that arm nothing (#13455's
  // delta review).
  void Promise.all([store.woken.list(), store.openClaims()])
    .then(([rows, claims]) => {
      if (rows.length > 0 || claims.open)
        void sweepNow()
          .then((hasWork) => {
            if (hasWork) arm()
          })
          .catch(report)
    })
    .catch(report)

  return {
    wake: (durableId) =>
      serial(durableId, async () => {
        // A wake leaves a row the timer must tend (a retry, a carried session's lease); an empty table disarms it again.
        arm()
        return await wakeNow(durableId)
      }),
    evaluate,
    sweep,
    stop: async () => {
      stopped = true
      cancelTimer?.()
      await Promise.allSettled([...chains.values()])
      cancelTimer?.()
      for (const entry of [...carried.values()]) forget(entry)
    },
  }
}
