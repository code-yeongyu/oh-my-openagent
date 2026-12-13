import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { startRpcPair, type RpcPair } from "./rpc-relay-parity-harness.ts"

// One engine and one session per leg for the whole file: the engine start is the only slow step, so the cases share it.
describe.skipIf(process.platform === "win32")("the local socket and delegated relay agree on session RPCs", () => {
  let rig: RpcPair | undefined
  const pair: Awaited<RpcPair["ready"]> = async (record) => {
    if (!rig) throw new Error("the parity pair was not started")
    return (await rig.ready)(record)
  }

  beforeAll(async () => {
    rig = startRpcPair()
    await rig.ready
  })

  afterAll(async () => {
    await rig?.close()
  })

  test("get_messages", async () => {
    expect(await pair({ type: "get_messages" })).toMatchObject({ success: true, data: { messages: [] } })
  })

  test("admit_external_message queues a notice", async () => {
    expect(
      await pair({ type: "admit_external_message", deliveryId: "pair-notice", text: "parity", deliverAs: "notice" }),
    ).toMatchObject({ success: true, data: { kind: "queued", queuePosition: 1 } })
  })

  test("admit_external_message refuses a delivery over the chain limit", async () => {
    expect(
      await pair({
        type: "admit_external_message",
        deliveryId: "over-limit",
        text: "parity",
        deliverAs: "followUp",
        whenIdle: "queue",
        chainCount: 3,
      }),
    ).toMatchObject({ success: false, errorCode: "chain_count_limit", errorData: { count: 3, limit: 2 } })
  })

  test("fork refuses an unknown entry", async () => {
    expect(await pair({ type: "fork", entryId: "no-such-entry" })).toMatchObject({
      success: false,
      error: "Invalid entry ID for forking",
    })
  })
})
