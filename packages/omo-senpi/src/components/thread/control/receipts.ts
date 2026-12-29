import type { ThreadToolAnswer, ThreadToolName, ThreadToolResult } from "../contracts"
import { gatewaySchemaRefusal } from "../errors"
import { GATEWAY_RECEIPT_RETENTION_MS } from "../gateway/constants"
import { hashArgs } from "../gateway/hash-args"
import { isLockWaitExceeded } from "../gateway/lock-wait"
import type { GatewayStore } from "../gateway/store"
import { thrown } from "../sdk-core/failures"
import { reportUnexpected, type UnexpectedPort } from "../../omo-sdk/unexpected-port"
import { failure, uncertainFailure } from "../tools/internals"
import { decodeNote, decodeResult, encodeNote, encodeResult, rerunsOnRepeat, storedKey } from "./receipt-record"
import { currentResult } from "../tools/thread-row"
import { controlRefusalOf } from "./port"
import { isUnacted } from "./unacted"

import { createRecoverySlots, RECEIPT_RECOVERY_MAX_KEYS } from "./receipt-recovery"
import { KEY_CONFLICT, keyBusy, recoveryFullRefusal, STORE_FAILED, STORE_LOCKED } from "./receipt-refusals"

export { RECEIPT_RECOVERY_MAX_KEYS }

/**
 * The repeat horizon of a control call's idempotency key (#14951): for this long after a keyed call is admitted, a repeat
 * under the same key answers that call's first outcome and acts no second time; a repeat with other arguments is
 * `idempotency_conflict`. Receipts leave the store by time only, at this horizon. For a CONTROL, a key reused after it is
 * a new call (no holder keeps a book for it). For a SEND (B9, #15021) the horizon only bounds this device's cache: the
 * holder still knows the key for the life of the thread, so a reuse past the horizon is answered as a repeat (the same
 * message) or `idempotency_conflict` (another message), never delivered a second time; reusing a send key for another
 * message is misuse. Every answer to a call that named its key carries `receipt_expires_at`.
 */
export const RECEIPT_HORIZON_MS = GATEWAY_RECEIPT_RETENTION_MS

/** #13426: the caller cancelled the call before it started; nothing ran. */
export const CANCELLED_BEFORE_START = failure(
  "cancelled",
  "The call was cancelled before it started; nothing ran.",
  "Call it again if it is still wanted.",
)
/** #13426: the closed note a reserved create recovery keeps when it is cancelled before it started and had no first cause. */
const CANCELLED_NOTE = encodeNote({ code: "cancelled" }, undefined)

/**
 * The calls that may run again under a key whose earlier run is uncertain, because the repeat cannot act twice:
 * thread_create finds the thread its first run made (#14060), and thread_set_model's switch carries an effect id the
 * holder answers from its ledger (#14939).
 */
const RETRIES_UNCERTAIN: ReadonlySet<ReceiptOperation> = new Set(["thread_create", "thread_set_model"])

/** Every keyed thread call: the tools', and the SDK's unload, which no tool takes (`ThreadUnloadParams`). */
export type ReceiptOperation = ThreadToolName | "thread_unload"

/** A thread_create in its resume form (#15280) resumes a run, so an uncertain earlier create is not its to retry. */
const isResume = (value: unknown): boolean =>
  typeof value === "object" && value !== null && "resume" in value && value.resume === true

/** A retry of an uncertain call: the first run's note, kept as it was stored. */
export type Retrying = { readonly error_note: string | null } | undefined

export type ReceiptScope = {
  readonly principal: string
  readonly operation: ReceiptOperation
  readonly idempotency_key: string
}

export type Admission =
  | {
      readonly kind: "run"
      readonly retrying?: { readonly error_note: string | null }
      /** When this call's receipt leaves the store: admission time plus the horizon. */
      readonly expires_at: number
    }
  | { readonly kind: "answer"; readonly result: ThreadToolResult }

/**
 * `explicit`: the caller named the key, so its answers carry `receipt_expires_at`. `inspect` only reads the key (#13426):
 * a mutation looks its key up before any work and is admitted at its first write, so a call cancelled in between holds
 * nothing. `cancelled` turns a store failure into the cancellation it raced.
 */
export type AdmitOptions = {
  readonly explicit?: boolean
  readonly inspect?: boolean
  readonly cancelled?: () => boolean
}

/** The answer to a call that named its key, with when its receipt expires (`RECEIPT_HORIZON_MS`). */
export const withReceiptExpiry = (result: ThreadToolResult, expiresAt: number): ThreadToolResult => ({
  ...result,
  receipt_expires_at: new Date(expiresAt).toISOString(),
})

/**
 * The one receipt protocol of a thread control call (#14951): a call under a key is admitted through the gateway store's
 * receipts, a repeat under the same key answers the first outcome and runs nothing, and the outcome is settled under the
 * key once the call ran. The thread tools and the thread SDK each hold one instance and run every control through it, so a
 * key means the same on every surface.
 */
/**
 * What a receipt records of a failed call, and so what a retry under its key replays (B8): an expected refusal's own
 * text (a schema refusal, `device_unavailable:`, `unsupported:`), never an unexpected exception's message.
 */
function failureNote(error: unknown): string {
  return JSON.stringify({ message: thrown(error).error.code })
}

export function createReceipts(
  store: Pick<GatewayStore, "toolReceiptBegin" | "toolReceiptSettle" | "toolReceiptRelease">,
  now: () => number,
  /** Where a store exception no rule expected goes (security ruling B8); absent, nowhere. Never into an answer. */
  onUnexpected?: UnexpectedPort,
) {
  // Receipts this process began but could not settle (the store gave up at its lock-wait bound): the row stays `prepared`
  // under this instance, which would answer `idempotency_in_progress` forever. A retry of such a key is
  // `idempotency_uncertain` with the note instead, bounded by the receipt horizon and `RECEIPT_RECOVERY_MAX_KEYS`.
  const unsettled = new Map<string, { readonly note: string; readonly expiresAt: number }>()
  const readUnsettled = (key: string, at: number): string | undefined => {
    const entry = unsettled.get(key)
    if (entry === undefined) return undefined
    if (entry.expiresAt <= at) {
      unsettled.delete(key)
      return undefined
    }
    return entry.note
  }
  const rememberUnsettled = (key: string, note: string, at: number): void => {
    unsettled.delete(key)
    if (unsettled.size >= RECEIPT_RECOVERY_MAX_KEYS) {
      for (const [candidate, entry] of unsettled) {
        if (entry.expiresAt <= at) unsettled.delete(candidate)
      }
      while (unsettled.size >= RECEIPT_RECOVERY_MAX_KEYS) {
        const oldest = unsettled.keys().next().value
        if (oldest === undefined) break
        unsettled.delete(oldest)
      }
    }
    unsettled.set(key, { note, expiresAt: at + GATEWAY_RECEIPT_RETENTION_MS })
  }
  const slots = createRecoverySlots()
  // Keys a call of this instance runs: a committed reservation under such a key is that call's, not a lost one.
  const running = new Set<string>()
  // The store sees the key only as its hash over the book's scope, so a lookup and the stored value agree and the store
  // cannot list anyone's keys (receipt-record.ts).
  // The store keeps the key as its digest over the scope (#16076); this instance's own maps key by the same hash, so
  // no caller key text is held here either.
  const keyOf = (scope: ReceiptScope) => storedKey(scope.principal, scope.operation, scope.idempotency_key)
  // The input of each call this instance runs, for its record (references, never text).
  const inputs = new Map<string, unknown>()
  // Each execution creates its own scope. Concurrent reads can repeat the same completed key;
  // none owns a reservation, even if another call takes the key after expiry.
  const rerunning = new WeakSet<ReceiptScope>()
  // The stored note of each uncertain call this instance retries: the retry's own answer reads it with its references
  // filled, and its receipt keeps it as stored (references, never the input).
  const firstNotes = new Map<string, string | null>()
  const unrecorded = (scope: ReceiptScope, what: string) => (settleError: unknown) => {
    reportUnexpected(onUnexpected, settleError)
    rememberUnsettled(keyOf(scope), `${what}, and its receipt could not be recorded.`, now())
  }

  async function admit(scope: ReceiptScope, value: unknown, options: AdmitOptions = {}): Promise<Admission> {
    const explicit = options.explicit === true
    const inspect = options.inspect === true
    // Nothing has run yet, so a store that cannot admit the receipt fails the call as data: the store lock held past its
    // wait bound is `overloaded`, any other store failure `internal_error`.
    const key = keyOf(scope)
    const at = now()
    // The slot is taken before the admission is awaited, so overlapping calls cannot all pass the check.
    if (!slots.recoverable(key, at) && !slots.admitting(key) && slots.full(at))
      return {
        kind: "answer",
        result: recoveryFullRefusal(),
      }
    let admission: Awaited<ReturnType<typeof store.toolReceiptBegin>>
    if (!inspect) slots.take(key)
    try {
      admission = await store.toolReceiptBegin({
        ...scope,
        now: at,
        args_hash: hashArgs(value),
        ...(inspect
          ? { inspect: true }
          : { retry_uncertain: RETRIES_UNCERTAIN.has(scope.operation) && !isResume(value) }),
      })
    } catch (error) {
      const locked = isLockWaitExceeded(error)
      const schema = gatewaySchemaRefusal(error)
      if (!inspect && !locked && schema === undefined) slots.remember(key, at + GATEWAY_RECEIPT_RETENTION_MS)
      if (options.cancelled?.() === true) return { kind: "answer", result: CANCELLED_BEFORE_START }
      if (locked) return { kind: "answer", result: STORE_LOCKED }
      if (schema !== undefined) return { kind: "answer", result: { kind: "error", error: schema } }
      reportUnexpected(onUnexpected, error)
      return { kind: "answer", result: STORE_FAILED }
    } finally {
      // The slot passes to the key's recovery entry when the failure left one; otherwise it is free again.
      if (!inspect) slots.release(key)
    }
    // The store committed this key's reservation for a call whose reply was lost, so nothing ran under it: the call resumes
    // as the reservation it found, a recovery keeping its first cause (#14623 review round 2 H1).
    const unsettledNote = readUnsettled(key, at)
    if (
      admission.kind === "in_progress" &&
      slots.recoverable(key, at) &&
      !running.has(key) &&
      unsettledNote === undefined
    )
      admission =
        admission.recovery === undefined
          ? { kind: "accepted", expires_at: admission.expires_at }
          : { kind: "retry", error_note: admission.recovery.error_note, expires_at: admission.expires_at }
    if (admission.kind !== "in_progress") unsettled.delete(key)
    if (!inspect || admission.kind === "replay" || admission.kind === "uncertain") slots.forget(key)
    if (admission.kind === "replay" && rerunsOnRepeat(scope.operation, admission.result) && !inspect) {
      // A keyed read records no content: a repeat with the same fingerprint runs the read again (#14951).
      rerunning.add(scope)
      return { kind: "run", expires_at: admission.expires_at }
    }
    if (admission.kind === "replay") {
      const result = currentResult(decodeResult(admission.result, value))
      const replayed =
        scope.operation === "thread_create" && result.kind === "ok" ? { ...result, deduplicated: true } : result
      return { kind: "answer", result: explicit ? withReceiptExpiry(replayed, admission.expires_at) : replayed }
    }
    if (admission.kind === "conflict") return { kind: "answer", result: KEY_CONFLICT }
    if (admission.kind === "in_progress") return { kind: "answer", result: keyBusy(unsettledNote) }
    // #14060: a call that failed after it may have acted recovers by running again; the call itself refuses unless it finds
    // what the first run did. The lookup only notes the recovery; the store reserved the receipt for this retry alone
    // (#14623 H1), so its answer settles it like a new call's.
    if (admission.kind === "uncertain") {
      if (!inspect || !RETRIES_UNCERTAIN.has(scope.operation))
        return { kind: "answer", result: uncertainFailure(decodeNote(admission.error_note, value)) }
      return {
        kind: "run",
        retrying: { error_note: decodeNote(admission.error_note, value) },
        expires_at: at + RECEIPT_HORIZON_MS,
      }
    }
    // A lookup that found a recovery (a retry) hands it to the call now: the call's body runs before its admission (#13426).
    if (inspect)
      return admission.kind === "retry"
        ? {
            kind: "run",
            retrying: { error_note: decodeNote(admission.error_note, value) },
            expires_at: admission.expires_at,
          }
        : { kind: "run", expires_at: admission.expires_at }
    running.add(key)
    inputs.set(key, value)
    if (admission.kind !== "retry") return { kind: "run", expires_at: admission.expires_at }
    firstNotes.set(key, admission.error_note)
    return {
      kind: "run",
      retrying: { error_note: decodeNote(admission.error_note, value) },
      expires_at: admission.expires_at,
    }
  }

  /** The call ran and answered `result`; a call that may have acted without an answer stays uncertain under its note. */
  async function settle(scope: ReceiptScope, result: ThreadToolAnswer, retrying: Retrying): Promise<void> {
    if (rerunning.delete(scope)) return
    // A call that may have acted (its reply was lost) has no answer yet: its receipt stays uncertain, so a retry under the
    // key runs it again, which finds what it did or answers uncertain again (#14060). The note keeps the first uncertain
    // answer's cause (#14569); a retry that fails in any way has not settled what the first run did, so its receipt stays
    // uncertain under that same note and its error is never replayed as final.
    const undecided =
      RETRIES_UNCERTAIN.has(scope.operation) &&
      result.kind === "error" &&
      (result.error.code === "idempotency_uncertain" || retrying !== undefined)
        ? ((retrying === undefined ? undefined : firstNotes.get(keyOf(scope))) ??
          encodeNote(result.error, inputs.get(keyOf(scope))))
        : undefined
    firstNotes.delete(keyOf(scope))
    const record = encodeResult(scope.operation, result, inputs.get(keyOf(scope)))
    inputs.delete(keyOf(scope))
    // #14323: nothing was sent or changed, so the refusal is no outcome of the key; a receipt the store does not drop (one
    // a recovery holds under its first cause, or a failed release) is settled as before.
    const released =
      undecided === undefined && isUnacted(result) && (await store.toolReceiptRelease(scope).catch(() => false))
    if (!released)
      await store
        .toolReceiptSettle({
          ...scope,
          now: now(),
          ...(undecided === undefined ? { result: record } : { error_note: undecided }),
        })
        .then(
          (settled) => {
            if (!settled) unrecorded(scope, "the call ran")(new Error("this call no longer held its receipt"))
          },
          unrecorded(scope, "the call ran"),
        )
    running.delete(keyOf(scope))
  }

  /** The call threw after it was admitted: it may have acted, so its receipt records the failure as uncertain. */
  async function fail(scope: ReceiptScope, error: unknown): Promise<void> {
    if (rerunning.delete(scope)) return
    const note = failureNote(error)
    inputs.delete(keyOf(scope))
    firstNotes.delete(keyOf(scope))
    await store
      .toolReceiptSettle({ ...scope, now: now(), error_note: note })
      .catch(unrecorded(scope, `the call failed (${note})`))
    running.delete(keyOf(scope))
  }

  /**
   * #13426: the admitted call was cancelled before anything mutating left this device. Nothing ran, so the receipt is
   * dropped and the same key runs again; a release the store cannot record leaves the key recoverable instead of
   * uncertain. A reserved recovery that ran nothing hands the receipt back as it was: uncertain under its first cause.
   */
  async function abandon(scope: ReceiptScope, retrying: { readonly error_note: string | null } | undefined) {
    if (rerunning.delete(scope)) return
    const key = keyOf(scope)
    const first = firstNotes.get(key)
    inputs.delete(key)
    firstNotes.delete(key)
    if (retrying === undefined) {
      const released = await store.toolReceiptRelease(scope).catch(() => false)
      if (!released) slots.remember(key, now() + GATEWAY_RECEIPT_RETENTION_MS)
    } else
      await store
        .toolReceiptSettle({ ...scope, now: now(), error_note: first ?? CANCELLED_NOTE })
        .catch(unrecorded(scope, "the recovery was cancelled before it started"))
    running.delete(key)
  }

  /**
   * #13426: the call was cancelled after its command left this device. The key stays held until the run itself settles
   * and then records what it actually did, so a same-key retry waits (in progress) or replays the real outcome.
   */
  function settleLate(scope: ReceiptScope, run: Promise<ThreadToolAnswer>, retrying: Retrying): void {
    void run.then(
      (late) => settle(scope, late, retrying),
      async (error: unknown) => {
        const refused = controlRefusalOf(error)
        if (refused !== undefined) return await settle(scope, { kind: "error", error: refused }, retrying)
        await fail(scope, error)
      },
    )
  }

  return {
    admit,
    settle,
    fail,
    abandon,
    settleLate,
    dispose: () => {
      slots.clear()
      unsettled.clear()
      inputs.clear()
      firstNotes.clear()
    },
  }
}

export type Receipts = ReturnType<typeof createReceipts>
