import { expect, test } from "bun:test"

import { answeredInTime, stoppedBy, waitSignal } from "./wait-signal"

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

// #16582 F5: a caller keeps one signal across many reads, and each read's combined signal stays reachable from it while
// a listener is on it, holding the read's answer: each read's abort listener must leave once the read is answered.
test("#given one caller signal kept across reads #when 200 reads answer in time #then no read leaves an abort listener behind", async () => {
  const caller = new AbortController()
  const call = answeredInTime(async () => ({ payload: new Uint8Array(16_384) }))
  const { addEventListener, removeEventListener } = AbortSignal.prototype
  let listening = 0
  AbortSignal.prototype.addEventListener = function (
    this: AbortSignal,
    ...args: Parameters<AbortSignal["addEventListener"]>
  ) {
    if (args[0] === "abort") listening += 1
    addEventListener.apply(this, args)
  }
  AbortSignal.prototype.removeEventListener = function (
    this: AbortSignal,
    ...args: Parameters<AbortSignal["removeEventListener"]>
  ) {
    if (args[0] === "abort") listening -= 1
    removeEventListener.apply(this, args)
  }
  try {
    for (let i = 0; i < 200; i++) await call(undefined, { signal: caller.signal })
  } finally {
    AbortSignal.prototype.addEventListener = addEventListener
    AbortSignal.prototype.removeEventListener = removeEventListener
  }
  expect(listening).toBe(0)
  expect(caller.signal.aborted).toBe(false)
})
