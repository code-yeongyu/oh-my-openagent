import type { DrainWakeEvent, GatewayAdmissionKind, SessionRuntimePort } from "./adapter"
import { decideDelivery, effectiveLaneOf } from "./decision"
import { createClaimedAdmitter } from "./drain-admit"
import { intakeAdmissionPass, type IntakeAdmission } from "./intake-admission"
import { isLockWaitExceeded } from "./lock-wait"
import type { GatewayStore } from "./store"
import type { ClaimOutcome, DeliveryRow, ProcessIdentity } from "./types"

export type { IntakeAdmission } from "./intake-admission"

export type InboxDrainResult = {
  readonly admitted: readonly { readonly delivery_id: string; readonly kind: GatewayAdmissionKind }[]
}

export type InboxDrainOptions = {
  readonly store: GatewayStore
  readonly runtime: SessionRuntimePort
  readonly durableId: string
  readonly incarnation?: string
  readonly sessionPath: () => string | null
  readonly now?: () => number
  readonly log?: (line: string) => void
  /** Shows the queued notice in the session's own UI (the extension UI `notify`). */
  readonly notify?: (text: string) => void
  /** A delivery this drain started, steered or queued into the session, with how it was admitted; runs on every pass, including a busy retry. */
  readonly onAdmitted?: (deliveryId: string, kind: "started" | "steered" | "queued") => void
  /** Asks the device service whether an intake row's sending device is admitted now (#13037 5.6); absent, no intake row is admitted. */
  readonly admitIntake?: (device: string) => Promise<IntakeAdmission>
  /** True while a woken session's row is opening under a live lease (A3.1.5): the pass admits nothing. */
  readonly wakeGated?: () => Promise<boolean>
  /** Test seams: act as another process, or stop between the two phases of an admission. */
  readonly _test?: {
    readonly identity?: ProcessIdentity
    readonly afterClaim?: (row: DeliveryRow) => void
    readonly afterAdmit?: (row: DeliveryRow, kind: string) => void
  }
}

export type InboxDrain = {
  readonly drain: (event: DrainWakeEvent) => Promise<InboxDrainResult>
  readonly isSessionReferenced: () => Promise<boolean>
  readonly heldDeliveries: () => ReadonlyMap<string, number>
  /** Cancels a pending busy retry; the drain is being retired. */
  readonly stop: () => void
}

/** The notice a session shows when a delivery waits behind its running turn or the user's draft. */
export function queuedNotice(row: Pick<DeliveryRow, "delivery_id" | "envelope">): string {
  return `remote message from ${row.envelope.actor} queued (${row.delivery_id})`
}

/**
 * Receiver half: the only path that moves a row out of `queued`. Each pass starts with the store's
 * `BEGIN IMMEDIATE` barrier (`reconcile`), then admits queued rows in seq order with a two-phase
 * claim - T1 claims the row, the runtime call runs outside any transaction, T2 records the
 * outcome. A row becomes `applied` only in a later barrier pass, once the runtime ledger reports
 * its transcript entry as `emitted`. A held row (the user is composing) costs no store write and
 * stops the pass, so nothing behind it overtakes it. A submission can settle without an editor
 * edit, so every wake uses the live gate even if the submission notification has not arrived.
 */
export function createInboxDrain(options: InboxDrainOptions): InboxDrain {
  const now = options.now ?? options.store.now
  const held = new Map<string, number>()
  const noticed = new Set<string>()
  let restored = false
  let chain: Promise<unknown> = Promise.resolve()

  function noticeQueued(row: DeliveryRow): void {
    if (options.notify === undefined || noticed.has(row.delivery_id)) return
    noticed.add(row.delivery_id)
    options.notify(queuedNotice(row))
  }

  async function identity(): Promise<ProcessIdentity> {
    return options._test?.identity ?? (await options.store.identity())
  }

  async function pass(): Promise<InboxDrainResult> {
    const self = await identity()
    const runtime = options.runtime
    const reconciled = await options.store.reconcile({
      now: now(),
      target_durable_id: options.durableId,
      self,
      ledger: runtime.listAdmittedDeliveries(),
      session_path: options.sessionPath(),
      turn_epoch: runtime.admissionGate().turn_epoch,
    })
    // The engine learns the ids this session issued before it started, once, and every id still promised (#15871).
    if (!restored && reconciled.turn_epoch_issued > 0) runtime.restoreTurnEpoch?.(reconciled.turn_epoch_issued)
    restored = true
    if (reconciled.reserved_through > 0) runtime.reserveTurnsThrough?.(reconciled.reserved_through)
    const reservedTurns = runtime.reserveTurnsThrough !== undefined
    for (const id of reconciled.dual_runtime)
      options.log?.(`dual_runtime: delivery ${id} is claimed by another live process for ${options.durableId}`)
    const admitted: { delivery_id: string; kind: GatewayAdmissionKind }[] = []
    if (held.size > 0 || noticed.size > 0) {
      const queuedIds = new Set(reconciled.queued.map((row) => row.delivery_id))
      for (const id of held.keys()) if (!queuedIds.has(id)) held.delete(id)
      for (const id of noticed) if (!queuedIds.has(id)) noticed.delete(id)
    }
    if ((await options.wakeGated?.()) === true) {
      for (const row of reconciled.queued) admitted.push({ delivery_id: row.delivery_id, kind: "held_draft" })
      return { admitted }
    }
    const admission = intakeAdmissionPass(options.admitIntake)
    function heldByInput(row: DeliveryRow, gate = runtime.admissionGate()): boolean {
      if (gate.can_admit) return false
      held.set(row.delivery_id, gate.editor_revision)
      noticeQueued(row)
      admitted.push({ delivery_id: row.delivery_id, kind: "held_draft" })
      return true
    }
    const admitClaimed = createClaimedAdmitter({
      store: options.store,
      runtime,
      durableId: options.durableId,
      self,
      now,
      admitted,
      held,
      noticeQueued,
      ...(options.log === undefined ? {} : { log: options.log }),
      ...(options.onAdmitted === undefined ? {} : { onAdmitted: options.onAdmitted }),
      ...(options._test?.afterAdmit === undefined ? {} : { afterAdmit: options._test.afterAdmit }),
    })
    // The pass's first row that would start the idle session is admitted last, after every later row of the pass has
    // joined it, so that one start carries them all.
    let heldStart: { readonly row: DeliveryRow; readonly claimed: DeliveryRow } | undefined
    // Follow-ups start one at a time, in order: once one starts or must wait, every later one waits too.
    let followUpsWait = false
    // On wake every queued steer and auto row joins the first turn (steer-all), and each promised follow-up then opens
    // its own turn after them, in order (#15871, LEAD ruling): the pass takes the mergeable rows first.
    const promised = (row: DeliveryRow) =>
      reservedTurns && row.mode_requested === "follow_up" && row.reserved_turn_epoch != null
    const mergeable = reconciled.queued.filter((row) => !promised(row))
    const passRows = [...mergeable, ...reconciled.queued.filter(promised)]
    // The receiver lost authority, not the row. The head is still queued: stop this pass
    // even if the opening might end before a later claim. Only a live opener is a hold.
    function fenced(claim: ClaimOutcome, index: number): boolean {
      if (claim.kind !== "lost" || claim.state !== "queued") return false
      if (claim.reason === "opening") {
        for (const row of passRows.slice(index)) admitted.push({ delivery_id: row.delivery_id, kind: "held_draft" })
      }
      return true
    }
    for (const [index, row] of passRows.entries()) {
      if (heldByInput(row)) break
      const verdict = await admission(row)
      // A new submission may have begun while we checked the sending device.
      const gate = runtime.admissionGate()
      if (heldByInput(row, gate)) break
      held.delete(row.delivery_id)
      if (verdict === "skip") continue
      if (verdict === "refuse") {
        await options.store.refuseQueued({ now: now(), delivery_id: row.delivery_id, reason: "sender_not_admitted" })
        admitted.push({ delivery_id: row.delivery_id, kind: "sender_not_admitted" })
        continue
      }
      const reservedTurn = reservedTurns ? row.reserved_turn_epoch : null
      if (row.mode_requested === "follow_up" && reservedTurn != null) {
        if (followUpsWait || heldStart !== undefined || runtime.phase() !== "idle") {
          followUpsWait = true
          noticeQueued(row)
          await options.store.holdQueued({
            now: now(),
            delivery_id: row.delivery_id,
            wait_kind: runtime.phase() === "waiting_question" ? "approval" : null,
          })
          // Reported, so a sender sees its follow-up queued on a live session rather than offline.
          admitted.push({ delivery_id: row.delivery_id, kind: "queued" })
          continue
        }
        followUpsWait = true
        const claimedFollowUp = await options.store.claim({
          now: now(),
          delivery_id: row.delivery_id,
          incarnation: options.incarnation,
          self,
          lane: "start",
        })
        if (fenced(claimedFollowUp, index)) break
        if (claimedFollowUp.kind !== "claimed") continue
        options._test?.afterClaim?.(claimedFollowUp.row)
        if ((await admitClaimed(row, claimedFollowUp.row, { startTurn: reservedTurn })) === "stop") break
        continue
      }
      const decision = decideDelivery(runtime.phase(), row.mode_requested, row.expected_turn_id, gate.turn_epoch)
      if (decision.kind !== "admit") {
        const reason = decision.kind === "refuse" ? decision.reason : "turn_conflict"
        await options.store.refuseQueued({ now: now(), delivery_id: row.delivery_id, reason })
        admitted.push({ delivery_id: row.delivery_id, kind: reason })
        continue
      }
      const starts = decision.expect === "started"
      const claimed = await options.store.claim({
        now: now(),
        delivery_id: row.delivery_id,
        incarnation: options.incarnation,
        self,
        lane: starts && heldStart !== undefined ? "steer" : effectiveLaneOf(decision),
      })
      if (fenced(claimed, index)) break
      if (claimed.kind !== "claimed") continue
      options._test?.afterClaim?.(claimed.row)
      // A run that began while the pass waited on the store takes the held start first, so the session still sees the
      // rows in seq order.
      if (heldStart !== undefined && runtime.phase() !== "idle") {
        const first = heldStart
        heldStart = undefined
        if ((await admitClaimed(first.row, first.claimed, {})) === "stop") break
      }
      if (starts && heldStart === undefined && index < mergeable.length - 1 && runtime.phase() === "idle") {
        heldStart = { row, claimed: claimed.row }
        continue
      }
      const step = await admitClaimed(row, claimed.row, heldStart === undefined ? {} : { joinsStart: true })
      if (step === "stop") break
    }
    if (heldStart !== undefined) await admitClaimed(heldStart.row, heldStart.claimed, {})
    const order = new Map(reconciled.queued.map((row, index) => [row.delivery_id, index]))
    admitted.sort((a, b) => (order.get(a.delivery_id) ?? 0) - (order.get(b.delivery_id) ?? 0))
    return { admitted }
  }

  // The protocol's single busy timer: a pass that gave up at the store's lock-wait bound (a writer
  // suspended while holding the lock) re-arms exactly one retry of the same wake after busy_timeout,
  // until a pass gets through. Nothing holds the store worker between attempts.
  let retry: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  // The pass that has not begun yet, if any. Wakes arrive two to six at a time when an answer starts
  // and when messages land (#18164), and a pass reads the store only once it begins, so every wake
  // that arrives before then is served by that one pass and shares its result. A wake that arrives
  // while a pass is running queues the next one, which later wakes share the same way.
  let pending: Promise<InboxDrainResult> | undefined

  function run(): Promise<InboxDrainResult> {
    if (pending !== undefined) return pending
    const next = chain.then(() => {
      pending = undefined
      return pass()
    })
    pending = next
    chain = next.catch(() => undefined)
    next.then(
      () => {
        clearTimeout(retry)
        retry = undefined
      },
      (error: unknown) => {
        if (!isLockWaitExceeded(error) || stopped || retry !== undefined) return
        options.log?.(
          `drain for ${options.durableId} is waiting on the store's write lock; retrying in ${options.store.busyTimeoutMs} ms`,
        )
        retry = setTimeout(() => {
          retry = undefined
          if (!stopped) void run().catch(() => undefined)
        }, options.store.busyTimeoutMs)
        retry.unref?.()
      },
    )
    return next
  }

  return {
    drain: run,
    isSessionReferenced: () => options.store.isReferenced(options.durableId),
    heldDeliveries: () => held,
    stop: () => {
      stopped = true
      clearTimeout(retry)
      retry = undefined
      held.clear()
      noticed.clear()
    },
  }
}
