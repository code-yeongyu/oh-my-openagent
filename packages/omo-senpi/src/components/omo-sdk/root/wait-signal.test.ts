import { expect, test } from "bun:test"

import { stoppedBy, waitSignal } from "./wait-signal"

// A call's deadline_ms runs on the root's timers port when one is given (the parity fakes' virtual clock, review of #15560
// at edd31e0097, M2), so a deadline never races a request on a wall-clock timer; with no port it is wall time.

test("#given timers #when the deadline's time passes on them #then the signal stops the call as timeout, and not before", () => {
  const due: (() => void)[] = []
  const signal = waitSignal({ deadline_ms: 60_000 }, { now: () => 0, after: (_ms, fire) => (due.push(fire), () => {}) })
  expect(signal?.aborted).toBe(false)
  for (const fire of due) fire()
  expect(signal?.aborted).toBe(true)
  expect(signal === undefined ? undefined : stoppedBy(signal).error.code).toBe("timeout")
})
