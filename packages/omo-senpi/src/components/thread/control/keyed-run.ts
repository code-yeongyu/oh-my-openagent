import { unlessAborted, withCallDeadline } from "../../call-budget/call-deadline"
import type { ThreadToolAnswer, ThreadToolResult } from "../contracts"
import { controlRefusalOf } from "./port"
import { CANCELLED_BEFORE_START } from "./receipt-book"
import type { Receipts, ReceiptScope, Retrying } from "./receipts"

/** #13426: thrown inside a call that was cancelled before its side effect started. */
const NOT_STARTED = Symbol("thread-call-not-started")

/**
 * How a keyed thread call ended (#13426, #14951). `answered`: its result, recorded under its key; `expires_at` is when
 * the receipt the call was admitted under leaves the store. `not_started`: the caller's signal stopped it before anything
 * mutating left this device, so nothing ran and its receipt was dropped. `stopped_after_dispatch`: the signal stopped it
 * after its command left, so it may have acted; the key stays held until the run settles and then records what it did.
 * `failed`: it threw after admission; the receipt keeps the failure as uncertain.
 */
export type KeyedOutcome<R extends ThreadToolAnswer> =
  | { readonly kind: "answered"; readonly result: R | ThreadToolResult; readonly expires_at?: number }
  | { readonly kind: "not_started" }
  | { readonly kind: "stopped_after_dispatch" }
  | { readonly kind: "failed"; readonly error: unknown }

export type KeyedRun = {
  readonly receipts: Receipts
  readonly scope: ReceiptScope
  readonly value: unknown
  /** false: the call owns its idempotency itself (a send), so it takes no receipt here. */
  readonly receipted: boolean
  /** A read owns its result once started, and is admitted before it runs. */
  readonly read: boolean
  readonly signal?: AbortSignal
  /** The call's own budget in ms from the start of its work; absent, no budget of its own. */
  readonly budgetMs?: number
}

/** What the work sees: the uncertain run it retries, and `started()`, called once its view is read and before it acts. */
export type KeyedWork = {
  readonly retrying: Retrying
  readonly started: () => void
}

const isCancelled = (signal: AbortSignal | undefined): boolean => signal?.aborted === true

/**
 * The one receipt protocol of a keyed thread call, for the thread tools and the thread core alike (#13426, #14995). A
 * mutation looks its key up before any work and is admitted at its first write (the call scope's `admit`, which the
 * write's `dispatchCall` awaits), so a call its caller stops in between holds nothing; a read is admitted before it runs.
 * A repeat under the key answers the first outcome and runs nothing; a control's typed refusal is the call's answer.
 */
export async function runKeyed<R extends ThreadToolAnswer>(
  run: KeyedRun,
  work: (step: KeyedWork) => Promise<R>,
): Promise<KeyedOutcome<R>> {
  const { receipts, scope, value, receipted, read, signal } = run
  let retrying: Retrying
  let expiresAt: number | undefined
  let admitted = false
  let dispatched = false
  let pending: Promise<KeyedOutcome<R> | undefined> | undefined
  // The lookup only reads; the admission itself reserves an uncertain create for this retry (#14623 H1).
  const begin = async (inspect: boolean): Promise<KeyedOutcome<R> | undefined> => {
    const admission = await receipts.admit(scope, value, { inspect, cancelled: () => isCancelled(signal) })
    if (admission.kind === "answer")
      return admission.result === CANCELLED_BEFORE_START
        ? { kind: "not_started" }
        : {
            kind: "answered",
            result: admission.result,
            ...(admission.expires_at === undefined ? {} : { expires_at: admission.expires_at }),
          }
    if (admission.retrying !== undefined) retrying = admission.retrying
    expiresAt = admission.expires_at
    if (!inspect) admitted = true
    return undefined
  }
  const admit = () => (pending ??= begin(false))
  const ready = async () => {
    if (dispatched) return
    if (isCancelled(signal)) throw NOT_STARTED
    if (receipted && !admitted && (await admit()) !== undefined) throw NOT_STARTED
  }
  // Nothing ran, so the receipt is dropped and the same key runs again; a release the store cannot record leaves the key
  // recoverable instead of uncertain.
  const notStarted = async (): Promise<KeyedOutcome<R>> => {
    if (pending !== undefined) await pending
    if (admitted) await receipts.abandon(scope, retrying)
    return { kind: "not_started" }
  }
  if (isCancelled(signal)) return await notStarted()
  let result: R | ThreadToolResult
  try {
    // Replay or recover an existing key before doing any work. For a fresh mutation the authoritative, transactional
    // admission waits until its port has finished preparing.
    if (receipted) {
      if (read) {
        const prior = await admit()
        if (isCancelled(signal)) return await notStarted()
        if (prior !== undefined) return prior
      } else {
        const lookup = begin(true)
        const prior = signal === undefined ? { value: await lookup } : await unlessAborted(lookup, signal)
        if (prior === undefined || isCancelled(signal)) return await notStarted()
        if (prior.value !== undefined) return prior.value
      }
    }
    const running = withCallDeadline(
      run.budgetMs === undefined ? undefined : Date.now() + run.budgetMs,
      async () =>
        await work({
          get retrying() {
            return retrying
          },
          // Reads own their result once started; mutators claim dispatch at the first write instead.
          started: () => {
            if (isCancelled(signal)) throw NOT_STARTED
            if (read) dispatched = true
          },
        }),
      signal,
      () => {
        if (!dispatched && isCancelled(signal)) throw NOT_STARTED
        dispatched = true
      },
      ready,
    )
    if (signal === undefined) result = await running
    else {
      const settled = await unlessAborted(running, signal)
      if (settled === undefined) {
        if (!dispatched) return await notStarted()
        if (receipted) receipts.settleLate(scope, running, retrying)
        return { kind: "stopped_after_dispatch" }
      }
      result = settled.value
    }
  } catch (error) {
    if (!dispatched && isCancelled(signal)) return await notStarted()
    // A transport may translate an admission refusal into its own failure. The receipt wins.
    const prior = pending === undefined ? undefined : await pending
    if (prior !== undefined) return prior
    if (error === NOT_STARTED) return await notStarted()
    // A control's typed refusal is the call's answer, recorded like one: a retry under the same key replays it.
    const refusal = controlRefusalOf(error)
    if (refusal === undefined) {
      if (admitted) await receipts.fail(scope, error)
      return { kind: "failed", error }
    }
    result = { kind: "error", error: refusal }
  }
  if (receipted && !admitted) {
    if (isCancelled(signal)) return await notStarted()
    const prior = await admit()
    if (prior !== undefined) return prior
    if (isCancelled(signal)) return await notStarted()
  }
  if (receipted) await receipts.settle(scope, result, retrying)
  return { kind: "answered", result, ...(expiresAt === undefined ? {} : { expires_at: expiresAt }) }
}
