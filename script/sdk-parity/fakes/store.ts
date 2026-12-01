import type { GatewayStore } from "../../../packages/omo-senpi/src/components/thread/gateway/store"
import type { StoreExtensionResult } from "../../../packages/omo-senpi/src/components/thread/gateway/store-extensions"
import type { DeliveryRow } from "../../../packages/omo-senpi/src/components/thread/gateway/types"
import { storedKey } from "../../../packages/omo-senpi/src/components/thread/control/receipt-record"
import type { Recorder } from "./recorder"

// The gateway store port over one recorder. Only the members the P1b cores reach are faked: the extension channel
// (store.register_extension {name, migrations: <count>, wakeDir?, sessionCallable?}, store.extension_call {name, op,
// args}, store.session_ops, store.session_call {name, op, args, caller}), the receipt book, the delivery rows a retract reads and refuses (store.list_deliveries, store.delivery_view,
// store.refuse_queued, over the `deliveries` of the store's given state) and the lifetime members. Any other member throws, naming itself, so a core that starts using one shows up as a
// failed run instead of a silent pass. A stated `{ code }` is the store's refusal with that code.

const answer = (result: unknown, fallback: unknown): StoreExtensionResult<never> => {
  const code = Reflect.get(Object(result), "code")
  if (typeof code === "string") return { kind: "refused", code: code as never, message: `fake store refused: ${code}` }
  return { kind: "ok", value: (result ?? fallback) as never }
}

// The receipt book every keyed thread control admits through (thread/control/receipts.ts, #14995): kept in memory with the
// real store's answers, because bookkeeping is no scenario's effect; a repeated key then acts once, as on the real store
// (gateway/store-tool-receipts.ts). Only a replay is recorded, as the read store.idempotency_get { key }: it is the one
// observable trace of a repeat that acted once.
type Receipt = {
  readonly hash: string
  status: "prepared" | "completed" | "uncertain"
  result?: unknown
  note?: string
}

// #14951 B1: the store only ever holds a hash of (principal, operation, key), never the caller's key. A recorded read names
// it back as the scenario's own key: the scenarios' keys are short names (k0..k99), so the one that hashes to it is found.
const SCENARIO_KEYS = Array.from({ length: 100 }, (_, index) => `k${index}`)
const scenarioKey = (request: {
  readonly principal: string
  readonly operation: string
  readonly idempotency_key: string
}) =>
  SCENARIO_KEYS.find((key) => storedKey(request.principal, request.operation, key) === request.idempotency_key) ??
  request.idempotency_key

function receiptBook(
  now: () => number,
  recorder: Recorder,
): Pick<GatewayStore, "toolReceiptBegin" | "toolReceiptSettle" | "toolReceiptRelease"> {
  const held = new Map<string, Receipt>()
  const expires_at = () => now() + 30 * 24 * 60 * 60 * 1000
  const keyOf = (scope: { readonly principal: string; readonly operation: string; readonly idempotency_key: string }) =>
    `${scope.principal}\u0000${scope.operation}\u0000${scope.idempotency_key}`
  return {
    toolReceiptBegin: async (request) => {
      const known = held.get(keyOf(request))
      if (known === undefined) {
        // A lookup (#13426) only reads, as the real store's does.
        if (request.inspect !== true) held.set(keyOf(request), { hash: request.args_hash, status: "prepared" })
        return { kind: "accepted", expires_at: expires_at() }
      }
      if (known.hash !== request.args_hash) return { kind: "conflict" }
      if (known.status === "completed") {
        recorder.record("store", "idempotency_get", { key: scenarioKey(request) })
        return { kind: "replay", result: known.result, expires_at: expires_at() }
      }
      if (known.status === "prepared") return { kind: "in_progress", expires_at: expires_at() }
      if (request.retry_uncertain !== true) return { kind: "uncertain", error_note: known.note ?? null }
      known.status = "prepared"
      return { kind: "retry", error_note: known.note ?? null, expires_at: expires_at() }
    },
    toolReceiptSettle: async (request) => {
      const known = held.get(keyOf(request))
      if (known?.status !== "prepared") return false
      if ("result" in request) Object.assign(known, { status: "completed", result: request.result })
      else Object.assign(known, { status: "uncertain", note: known.note ?? request.error_note })
      return true
    },
    toolReceiptRelease: async (scope) => {
      const known = held.get(keyOf(scope))
      return known?.status === "prepared" && known.note === undefined && held.delete(keyOf(scope))
    },
  }
}

// The delivery rows of the store's given state, kept per setup so a step sees what the call before it left. A refusal
// takes a row only while it is queued, as the real store's (store-ops.ts refuseQueued), so a row a step already refused
// answers false.
function deliveryBook(
  recorder: Recorder,
  now: () => number,
): Pick<
  GatewayStore,
  | "list"
  | "deliveryView"
  | "refuseQueued"
  | "enqueue"
  | "completeReceipt"
  | "abandonReceipt"
  | "receiptOutcome"
  | "sessionOwner"
  | "sessionWait"
  | "woken"
> {
  const rows = new Map<string, DeliveryRow>(
    ((recorder.given("store")["deliveries"] as readonly DeliveryRow[] | undefined) ?? []).map((row) => [
      row.delivery_id,
      { ...row },
    ]),
  )
  return {
    // A delivery the gateway engine writes (store.insert_delivery {thread, mode, expected_turn_id?}): the row it inserts
    // stays queued, as one no drain has taken yet; a stated `{ code }` is the store's refusal.
    enqueue: async (request) => {
      const { result } = recorder.record("store", "insert_delivery", {
        thread: request.target_durable_id,
        mode: request.mode,
        ...(request.expected_turn_id === null ? {} : { expected_turn_id: request.expected_turn_id }),
      })
      const code = Reflect.get(Object(result), "code")
      if (typeof code === "string")
        return { kind: "refused", code: code as never, message: `fake store refused: ${code}` }
      const row: DeliveryRow = {
        delivery_id: request.delivery_id,
        target_durable_id: request.target_durable_id,
        seq: rows.size + 1,
        sender: request.sender_principal,
        sender_turn: request.sender_turn,
        envelope: {} as DeliveryRow["envelope"],
        body: request.body,
        bytes: Buffer.byteLength(request.body),
        mode_requested: request.mode,
        mode_effective: null,
        expected_turn_id: request.expected_turn_id,
        state: "queued",
        reason: null,
        admitted_by: null,
        claimed_at: null,
        attempt: 0,
        admission_kind: null,
        wait_kind: null,
        turn_epoch: null,
        root_id: request.delivery_id,
        hop: 0,
        created_at: now(),
        updated_at: now(),
        expires_at: now() + 24 * 60 * 60 * 1000,
      }
      rows.set(row.delivery_id, row)
      return { kind: "inserted", row, queue_position: 0 }
    },
    completeReceipt: async () => true,
    abandonReceipt: async () => true,
    receiptOutcome: async () => ({ kind: "pending" }),
    sessionOwner: async () => null,
    // A delivery no live session admitted (an ended session's) asks this process's same-device wake (#15689): no session
    // is held, so the wake is requested, a bookkeeping row with no table operation.
    sessionWait: {
      read: async () => null,
      write: async () => undefined,
      clear: async () => undefined,
      waitingOn: async () => null,
    },
    woken: { request: async () => undefined } as unknown as GatewayStore["woken"],
    list: async (filter = {}) => {
      recorder.record("store", "list_deliveries", { ...filter })
      return [...rows.values()].filter(
        (row) => filter.target_durable_id === undefined || row.target_durable_id === filter.target_durable_id,
      )
    },
    deliveryView: async (deliveryId) => {
      recorder.record("store", "delivery_view", { delivery_id: deliveryId })
      const row = rows.get(deliveryId)
      return row === undefined ? null : { row, queue_position: 0 }
    },
    refuseQueued: async ({ delivery_id, reason }) => {
      recorder.record("store", "refuse_queued", { delivery_id, reason })
      const row = rows.get(delivery_id)
      if (row?.state !== "queued") return false
      rows.set(delivery_id, { ...row, state: "refused", reason })
      return true
    },
  }
}

export function storePort(recorder: Recorder, now: () => number): GatewayStore {
  const faked: Partial<GatewayStore> = {
    busyTimeoutMs: 0,
    now,
    ...receiptBook(now, recorder),
    ...deliveryBook(recorder, now),
    registerStoreExtension: async (extension) => {
      const { result } = recorder.record("store", "register_extension", {
        name: extension.name,
        migrations: extension.migrations.length,
        ...(extension.wakeDir === undefined ? {} : { wakeDir: extension.wakeDir }),
        ...(extension.sessionCallable === undefined ? {} : { sessionCallable: extension.sessionCallable }),
      })
      return answer(result, { version: 1 })
    },
    extensionCall: async (name, op, args) => {
      const { result } = recorder.record("store", "extension_call", { name, op, args: args as never })
      return answer(result, null)
    },
    // The session channel (T1e #14953): the declarations are the given store's `extensions` (a fixture extension's
    // DeclaredSessionOp rows), and a call records the caller the store would stamp.
    sessionCallableOps: async () => {
      recorder.record("store", "session_ops", {})
      return (recorder.given("store")["extensions"] ?? []) as never
    },
    extensionSessionAwait: async (name, op, args, caller) => {
      const { result } = recorder.record("store", "session_call", {
        name,
        op,
        args: args as never,
        caller: caller.callerDurableId,
      })
      return answer(result, null)
    },
    dispose: async () => undefined,
  }
  return new Proxy(faked as GatewayStore, {
    get: (target, key, receiver) => {
      if (Reflect.has(target, key) || typeof key === "symbol" || key === "then")
        return Reflect.get(target, key, receiver)
      return () => {
        throw new Error(`fake store: ${key} is not faked; a scenario that reaches it needs this fake extended`)
      }
    },
  })
}
