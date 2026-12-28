import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createGatewayStore, type GatewayStore } from "../gateway/store"
import type { OutboundDelivery } from "../gateway/transport"
import { B_ROW, createRemoteThreadFixture } from "../thread-remote-fixture"
import { createRelayTransport } from "./relay-transport"

// #12952 item 2: a send that ends before anything is sent drops its `prepared` receipt, so a retry under the same key
// is a fresh send. When the drop itself fails, the receipt is settled instead, so a retry answers at once rather than
// waiting on a receipt nobody will finish.

const { account, cleanup } = createRemoteThreadFixture()
const directories: string[] = []
const stores: GatewayStore[] = []
afterEach(async () => {
  await cleanup()
  await Promise.all(stores.splice(0).map((store) => store.dispose()))
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

type Sent = { readonly rpc?: Readonly<Record<string, unknown>> }
const admits = (sent: readonly Sent[]) => sent.filter((entry) => entry.rpc?.["type"] === "admit_external_message")

function gatewayStore(): GatewayStore {
  const agentDir = mkdtempSync(join(tmpdir(), "relay-receipt-release-"))
  directories.push(agentDir)
  const store = createGatewayStore({ agentDir })
  stores.push(store)
  return store
}

const delivery = (key: string): OutboundDelivery => ({
  sender: { kind: "session", durable_id: "dur-caller", name: "planner" },
  caller_id: "dur-caller",
  target: { kind: "remote", row: B_ROW },
  text: "hello",
  mode: "auto",
  idempotency_key: key,
  args: { thread: B_ROW.session_id, message: "hello" },
})

function relayOver(
  remote: Parameters<typeof createRelayTransport>[0]["remote"],
  store: GatewayStore,
  provenance: () => Promise<{ workspace: string; project: string }>,
) {
  return createRelayTransport({
    remote,
    store,
    senderProvenance: provenance,
    log: () => {},
    heldRetryDelaysMs: [5],
    retryDelay: async () => {},
  })
}

const failingProvenance = async (): Promise<{ workspace: string; project: string }> => {
  throw new Error("provenance unavailable")
}
const provenance = async () => ({ workspace: "w", project: "p" })

describe("a send that throws before anything is sent (#12952)", () => {
  test("#given the sender's provenance throws #when the same key is sent again #then the retry is a fresh send that reaches the device once", async () => {
    const a = account()
    const store = gatewayStore()
    await expect(relayOver(a.remote, store, failingProvenance).deliver(delivery("k-release"))).rejects.toThrow(
      "provenance unavailable",
    )
    expect(admits(a.sent)).toHaveLength(0)

    const retried = await relayOver(a.remote, store, provenance).deliver(delivery("k-release"))
    expect(retried).toMatchObject({ kind: "ok" })
    expect(admits(a.sent)).toHaveLength(1)
  })

  test("#given the receipt cannot be dropped #when the same key is sent again #then the retry answers at once from the settled receipt and sends nothing", async () => {
    const a = account()
    const base = gatewayStore()
    const store: GatewayStore = { ...base, toolReceiptRelease: async () => false }
    await expect(relayOver(a.remote, store, failingProvenance).deliver(delivery("k-settled"))).rejects.toThrow(
      "provenance unavailable",
    )

    const retried = await relayOver(a.remote, store, provenance).deliver(delivery("k-settled"))
    expect(retried).not.toMatchObject({ error: { code: "idempotency_in_progress" } })
    expect(admits(a.sent)).toHaveLength(0)
  })
})
