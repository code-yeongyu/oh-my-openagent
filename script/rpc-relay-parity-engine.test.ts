import { expect, test } from "bun:test"
import { withRpcPair } from "./rpc-relay-parity-harness.ts"

test.skipIf(process.platform === "win32")(
  "the local socket and delegated relay agree on session RPCs",
  async () => {
    await withRpcPair(async (pair) => {
      expect(await pair({ type: "get_messages" })).toMatchObject({ success: true, data: { messages: [] } })
      expect(
        await pair({ type: "admit_external_message", deliveryId: "pair-notice", text: "parity", deliverAs: "notice" }),
      ).toMatchObject({ success: true, data: { kind: "queued", queuePosition: 1 } })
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
      expect(await pair({ type: "fork", entryId: "no-such-entry" })).toMatchObject({
        success: false,
        error: "Invalid entry ID for forking",
      })
    })
  },
  120_000,
)
