import { expect, test } from "bun:test"
import { readReceipt } from "../remote/receipt"
import type { GatewayStore } from "./store"

for (const principal of [undefined, "cli:501"])
  test(`receipt ownership with ${principal ?? "session default"} is local only`, async () => {
    let local: unknown, remote: unknown
    const store: Pick<GatewayStore, "now" | "remoteReceipt" | "receiptOutcome" | "reconcileRemoteReceipt"> = {
      now: () => 42,
      remoteReceipt: async (r) => {
        remote = r
        return null
      },
      receiptOutcome: async (r) => {
        local = r
        return { kind: "pending" }
      },
      reconcileRemoteReceipt: async () => {
        throw new Error("unexpected reconciliation")
      },
    }
    expect(await readReceipt(store, undefined, "s-1", "s-2", "d", 42, principal)).toMatchObject({
      kind: "ok",
      outcome: { kind: "pending" },
    })
    expect(remote).toEqual({ now: 42, principal: "session:s-1", delivery_id: "d" })
    expect(local).toEqual({
      now: 42,
      principal: principal ?? "session:s-1",
      delivery_id: "d",
      target_durable_id: "s-2",
    })
  })
