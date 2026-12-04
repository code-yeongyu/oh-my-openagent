import { expect, test } from "bun:test"
import { worldWith, THREAD } from "../../remote/attach.test-support"
import { clientOn, closeClients, fakeClock, startOwner } from "../../remote/testing/fake-service"
import { personSurface } from "../../remote/person-surface"

test("a repeated keyed send-and-watch opens a new watch but replays the first receipt without a second engine prompt", async () => {
  const owner = await startOwner(
    worldWith({ isStreaming: false }, [], {
      reply: { isStreaming: false, disposition: "started", kind: "started", turnId: "7" },
    }),
  )
  const client = clientOn(owner.stateDir, fakeClock())
  const surface = personSurface(client, "test")
  const request = { text: "once", idempotency_key: "same" }
  try {
    const first = await surface.sendWithReply(THREAD, request, {})
    if (first.kind !== "ok") throw Error(first.code)
    first.stream.stop()
    const again = await surface.sendWithReply(THREAD, request, {})
    if (again.kind !== "ok") throw Error(again.code)
    again.stream.stop()
    expect(again.receipt.delivery_id).toBe(first.receipt.delivery_id)
    expect(owner.state.commands.filter((c) => c.type === "prompt")).toHaveLength(1)
  } finally {
    await surface.sessions.close?.()
    await closeClients()
  }
})
