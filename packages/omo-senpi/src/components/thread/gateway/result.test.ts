import { afterEach, expect, test } from "bun:test"

import { resultFromRow } from "./result"
import { createGatewayHarness, type GatewayHarness } from "./testing/harness"

// #16509: a send receipt names its delivery with FAP's kinds; the store and the engine keep their own admission words.

let harness: GatewayHarness | undefined
afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

test("#given every row state and admission a send can be answered from #when it becomes a receipt #then its delivery kind is a FAP name, never started, steered or queued", async () => {
  const h = (harness = createGatewayHarness())
  const sender = h.session("a")
  h.phantom("t")
  const sent = await sender.engine.deliver({ sender: { kind: "session", durable_id: "a" }, target: "t", text: "x" })
  if (sent.kind !== "ok") throw new Error("send refused")
  const [row] = await sender.store.list({ target_durable_id: "t" })
  if (row === undefined) throw new Error("no row")
  const answered = (state: "queued" | "admitted" | "applied", admission_kind: string | null, offline = false) =>
    resultFromRow({ ...row, state, admission_kind, turn_epoch: 3 }, 1, null, false, offline)

  const kinds = [
    answered("queued", null),
    answered("queued", null, true),
    answered("admitted", "started"),
    answered("applied", "steered"),
    answered("admitted", "queued"),
    answered("admitted", "held"),
  ].map((result) => (result.kind === "ok" ? result.delivery.kind : result.kind))

  expect(kinds).toEqual(["follow_up", "queued_offline", "new_turn", "steer", "follow_up", "follow_up"])
})
