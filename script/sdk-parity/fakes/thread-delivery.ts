import type { GatewayStore } from "../../../packages/omo-senpi/src/components/thread/gateway/store"
import type { DeliveryRow } from "../../../packages/omo-senpi/src/components/thread/gateway/types"
import type { Recorder } from "./recorder"
export function deliveryBook(
  recorder: Recorder,
  now: () => number,
): Pick<
  GatewayStore,
  | "deliveryView"
  | "enqueue"
  | "recordOutcome"
  | "completeReceipt"
  | "abandonReceipt"
  | "receiptOutcome"
  | "sessionOwner"
  | "sessionWait"
  | "list"
  | "woken"
  | "refuseQueued"
> {
  const receipts = new Map<string, { hash: string; answer?: unknown }>()
  const receiptKey = (principal: string, key: string) => principal + "\0" + key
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
      const key = receiptKey(request.sender_principal, request.receipt.idempotency_key),
        prior = receipts.get(key)
      if (prior) {
        recorder.record("store", "idempotency_get", { key: request.receipt.idempotency_key })
        return prior.hash !== request.receipt.args_hash
          ? { kind: "refused", code: "idempotency_conflict", message: "key already names another send" }
          : prior.answer === undefined
            ? { kind: "refused", code: "idempotency_in_progress", message: "pending" }
            : { kind: "replay", result: prior.answer }
      }
      const { result } = recorder.record("store", "insert_delivery", {
        thread: request.target_durable_id,
        mode: request.mode,
        principal: request.sender_principal,
        ...(request.authority === undefined ? {} : { authority: request.authority }),
        ...(request.collapse_key === undefined ? {} : { collapse_key: request.collapse_key }),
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
      receipts.set(key, { hash: request.receipt.args_hash })
      rows.set(row.delivery_id, row)
      return { kind: "inserted", row, queue_position: 0 }
    },
    recordOutcome: async (request) => {
      const row = rows.get(request.delivery_id)
      if (!row || request.outcome.kind !== "admitted") return { kind: "lost", state: row?.state ?? null }
      const next: DeliveryRow = {
        ...row,
        state: "admitted",
        admission_kind: request.outcome.admission_kind,
        turn_epoch: request.outcome.turn_epoch,
      }
      rows.set(row.delivery_id, next)
      return { kind: "claimed", row: next }
    },
    completeReceipt: async (request) => {
      const r = receipts.get(receiptKey(request.principal, request.idempotency_key))
      if (!r) return false
      r.answer = request.result
      return true
    },
    abandonReceipt: async () => true,
    receiptOutcome: async (request) => {
      recorder.record("store", "read_receipt", {
        thread: request.target_durable_id,
        delivery_id: request.delivery_id,
        principal: request.principal,
      })
      return (recorder.given("store")["receipt_outcome"] ?? { kind: "pending" }) as Awaited<
        ReturnType<GatewayStore["receiptOutcome"]>
      >
    },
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
    // A retract (#15871) takes a row only while it is queued, as the real store's (store-ops.ts refuseQueued), so a row a
    // step already refused answers false.
    refuseQueued: async ({ delivery_id, reason }) => {
      recorder.record("store", "refuse_queued", { delivery_id, reason })
      const row = rows.get(delivery_id)
      if (row?.state !== "queued") return false
      rows.set(delivery_id, { ...row, state: "refused", reason })
      return true
    },
  }
}
