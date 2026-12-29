import { expect, mock, test } from "bun:test"
import { assembleThreadFacade } from "../thread-assembly"
import { createGatewayHarness } from "../../thread/gateway/testing/harness"
import type { OmoPrincipal } from "../contract"
import type { ThreadHost } from "../../thread/tools/ports"

test("read discriminates real retained receipts by exact principal and target, before opening any host or transcript", async () => {
  const h = createGatewayHarness()
  const sender = h.session("sender")
  h.phantom("target")
  const hostCall = mock(async () => {
    throw new Error("receipt reached a host")
  })
  const host: ThreadHost = {
    socket: "unused",
    listSessions: hostCall,
    listView: hostCall,
    openSession: hostCall,
    getMessages: hostCall,
    getState: hostCall,
    prompt: hostCall,
    interrupt: hostCall,
    setSessionName: hostCall,
    setModel: hostCall,
    getAvailableModels: hostCall,
    setThinkingLevel: hostCall,
    getAvailableThinkingLevels: hostCall,
  }
  const rootFor = (principal: OmoPrincipal) =>
    assembleThreadFacade({
      principal,
      cwd: h.agentDir,
      agentDir: h.agentDir,
      env: { HOME: h.agentDir },
      ports: { store: h.store(), host, now: () => h.clock.now },
    }).root
  const own = rootFor({ kind: "session", session_id: "sender" }),
    other = rootFor({ kind: "session", session_id: "other" }),
    connector = rootFor({ kind: "connector", binding: "one" }),
    service = rootFor({ kind: "service" })
  try {
    const sent = await sender.engine.deliver({
      sender: { kind: "session", durable_id: "sender" },
      target: "target",
      text: "private transcript canary",
      idempotency_key: "original",
    })
    if (sent.kind !== "ok") throw Error("missing committed delivery")
    await sender.store.refuseQueued({ now: h.clock.now, delivery_id: sent.delivery_id, reason: "target_closed" })
    const receipt = { thread: "target", delivery_id: sent.delivery_id }
    const start = h.wakes.length
    expect(await own.threads.read(receipt)).toEqual({
      kind: "ok",
      ...receipt,
      outcome: { kind: "refused", reason: "target_closed" },
    })
    for (const [root, request] of [
      [other, receipt],
      [own, { ...receipt, thread: "different" }],
      [own, { ...receipt, delivery_id: "unknown" }],
    ] as const)
      expect(await root.threads.read(request)).toEqual({
        kind: "ok",
        ...request,
        outcome: { kind: "outcome_unavailable" },
      })
    for (const id of [sent.delivery_id, "unknown"]) {
      expect(await connector.threads.read({ ...receipt, delivery_id: id })).toMatchObject({
        kind: "error",
        error: { code: "not_implemented" },
      })
      expect(await service.threads.read({ ...receipt, delivery_id: id })).toMatchObject({
        kind: "error",
        error: { code: "sender_not_allowed" },
      })
    }
    expect(await connector.threads.read({ thread: "target" })).toMatchObject({
      kind: "error",
      error: { code: "sender_not_allowed" },
    })
    expect(h.wakes).toHaveLength(start)
    expect(hostCall).not.toHaveBeenCalled()
  } finally {
    await Promise.all([own, other, connector, service].map((root) => root.dispose()))
    await h.dispose()
  }
})
