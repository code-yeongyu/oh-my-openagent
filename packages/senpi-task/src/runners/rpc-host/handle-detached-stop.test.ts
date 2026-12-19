import { expect, test } from "bun:test"

import { bounded } from "../../lifecycle/__fixtures__/live-parent-fakes"
import { manualRecoveryClock } from "./__fixtures__/manual-recovery-clock"
import { createHostSessionHandle } from "./handle"
import { fakeSessionPort, FAKE_SESSION } from "./handle.test-support"
import type { HostSessionReattached } from "./reattach"

for (const expired of [false, true]) {
  test(`#given a parent detached during a pending stop #when a reattach joins a live session ${expired ? "after" : "before"} its deadline #then the old parent drops only the attachment (#17202)`, async () => {
    // given
    const clock = manualRecoveryClock()
    const original = fakeSessionPort()
    const current = fakeSessionPort()
    const opened = Promise.withResolvers<HostSessionReattached>()
    const started = Promise.withResolvers<() => boolean>()
    const handle = createHostSessionHandle({
      client: original,
      session: FAKE_SESSION,
      taskId: "st_detached_stop",
      heartbeatIntervalMs: 60_000,
      now: () => 0,
      closeGraceMs: 100,
      openDisposition: "attached",
      transportRecovery: { clock },
      reattach: (_lost, abandoned) => {
        started.resolve(abandoned ?? (() => false))
        return opened.promise
      },
    })
    try {
      await handle.startInitialPrompt("hold")
      original.loseTransport()
      const abandoned = await bounded(started.promise)
      const stopping = handle.stopWhenReachable()
      expect(abandoned()).toBe(false)

      // when - a pending cancel is now the next parent's obligation, not the old connection's
      await handle.detach()
      const retired = abandoned()
      if (expired) clock.expire()
      opened.resolve({ client: current, session: FAKE_SESSION, attached: true })
      await bounded(stopping)
      await new Promise<void>((resolve) => setImmediate(resolve))

      // then
      expect(current.sent).toEqual([])
      expect(current.closes).toBe(0)
      expect(current.detaches).toBe(1)
      expect(retired).toBe(true)
      expect(handle.hostEndAnswered()).toBe(false)
    } finally {
      clock.expire()
      await handle.dispose()
    }
  })
}
