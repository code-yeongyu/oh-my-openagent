import type { ThreadToolResult } from "../contracts"
import { createReceipts, type Receipts } from "../control/receipt-book"
import type { GatewayStore } from "../gateway/store"
import type { DeliveryOutcome, DeliveryTarget } from "../gateway/transport"

/**
 * Who may share a send's idempotency key (security owner's ruling, #15021): a person, a script and a session are one class,
 * so one sender's repeat through another surface is the same send; a connector and a service each have their own, so a
 * lower-trust caller can neither pre-empt nor probe a higher one's keys. The holder-side id is derived from the same three.
 */
export type SendClass = "local" | "connector" | "service"

/**
 * The one book every keyed send to a thread on this device admits through before any transport (#15021): scoped by
 * (resolved thread, key, class), so the same key sent to one thread through the tools, the SDK and `omo thread` delivers
 * once. A send to another device answers from the relay transport's own receipt instead. A replay answers the outcome
 * and identifiers only, never the message; a different message under the key is `idempotency_conflict`, with no text from
 * either side. Accepted within one class: a guessed key shows that a send under it exists, and a principal already
 * allowed to send to the thread can take a key first. Until the engine shares one id space between prompts and
 * deliveries (senpi#7479), the guarantee holds for sends from ONE device. This book is the device's cache (time-only
 * eviction, `RECEIPT_HORIZON_MS`); the holder remembers the key for the thread's life (B9), so a reuse past the horizon
 * is a repeat or a conflict there, never a second delivery.
 */
export async function throughSendBook(
  store: GatewayStore,
  target: DeliveryTarget,
  key: string,
  sendClass: SendClass,
  hashed: unknown,
  deliver: () => Promise<DeliveryOutcome>,
  /** The repeated delivery's current outcome, as the gateway's own replay reports it (pending, admitted, ...). */
  outcomeOf?: (delivery: { readonly delivery_id: string; readonly thread_id: string }) => Promise<unknown>,
): Promise<DeliveryOutcome> {
  // A send to another device has its own receipt in the relay transport: one hand-off per sender, and a repeat answers
  // the holder's reconciled outcome (pending, applied, refused, outcome_unavailable), which this book would hide.
  if (target.kind === "remote") return await deliver()
  const receipts = bookOf(store)
  const thread = `here/${target.thread_id}`
  const scope = { principal: `send:${sendClass}:${thread}`, operation: "thread_send" as const, idempotency_key: key }
  const admission = await receipts.admit(scope, hashed)
  if (admission.kind === "answer") {
    const replay = replayed(admission.result)
    if (replay.kind !== "ok" || outcomeOf === undefined) return replay
    const ids = replay as unknown as { readonly delivery_id?: unknown; readonly thread_id?: unknown }
    if (typeof ids.delivery_id !== "string" || typeof ids.thread_id !== "string") return replay
    return {
      ...replay,
      outcome: await outcomeOf({ delivery_id: ids.delivery_id, thread_id: ids.thread_id }),
    } as DeliveryOutcome
  }
  let sent: DeliveryOutcome
  try {
    sent = await deliver()
  } catch (error) {
    await receipts.fail(scope, error)
    throw error
  }
  // A refused send wrote nothing (the gateway's own rule, #12925): its receipt is dropped, so the same key runs again and
  // answers the refusal it meets then, never a replay of one the caller may since have addressed.
  // An uncertain answer may have delivered, so it is recorded and replayed like any send that may have acted.
  if (sent.kind === "error" && !sent.error.code.endsWith("_uncertain")) {
    await receipts.abandon(scope, admission.retrying)
    return sent
  }
  await receipts.settle(scope, sent as ThreadToolResult, admission.retrying)
  return sent
}

const books = new WeakMap<GatewayStore, Receipts>()

function bookOf(store: GatewayStore): Receipts {
  const known = books.get(store)
  if (known !== undefined) return known
  const made = createReceipts(store, store.now)
  books.set(store, made)
  return made
}

const IDENTIFIERS = [
  "kind",
  "outcome",
  "delivery",
  "delivery_id",
  "thread_id",
  "effective_mode",
  "message_seq",
  "device",
  "collapsed",
] as const

/**
 * The delivery kind a repeated send reports: the recorded kind (the current kind from slice D1, #14941, which changes
 * this one function to ask the holder).
 */
function repeatedDeliveryKind(recorded: Record<string, unknown>): unknown {
  return recorded["delivery"]
}

/** A replayed send: its outcome and identifiers, marked deduplicated; a refusal replays as recorded. */
function replayed(result: ThreadToolResult): DeliveryOutcome {
  if (result.kind !== "ok") return result as DeliveryOutcome
  const recorded = result as Record<string, unknown>
  const kept = Object.fromEntries(
    IDENTIFIERS.filter((field) => field in recorded).map((field) => [field, recorded[field]]),
  )
  // The book's reader names the thread `thread` (thread-row.ts `currentResult`); a delivery outcome names it `thread_id`.
  const thread = recorded["thread_id"] ?? recorded["thread"]
  const delivery = repeatedDeliveryKind(recorded)
  return {
    ...kept,
    ...(delivery === undefined ? {} : { delivery }),
    ...(thread === undefined ? {} : { thread_id: thread }),
    deduplicated: true,
  } as unknown as DeliveryOutcome
}
