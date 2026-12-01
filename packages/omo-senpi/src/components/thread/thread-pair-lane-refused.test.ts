import { afterEach, describe, expect, test } from "bun:test"
import type { PairLaneRefusal } from "./remote/ports"
import { provenanceOf } from "./refusal-texts"
import { createRemoteThreadFixture } from "./thread-remote-fixture"

const { account, surface, cleanup } = createRemoteThreadFixture()
afterEach(cleanup)

// #16024: the relay refuses this device's pair lane toward b (too_old), so this device's service never pairs with b and
// answers host_not_answering. The answer names that lane and how long ago it last carried a record, never a plain retry.
// Both instants are this device's clock as the port reports them, so the age is fixed here.
const OBSERVED_MS = Date.UTC(2026, 11, 1, 5, 37, 0)
const FIVE_DAYS_MS = 5 * 86_400_000
const refused = (last_accepted_ms: number | null): PairLaneRefusal => ({
  lane: "pair",
  relay_reason: "too_old",
  observed_ms: OBSERVED_MS,
  last_accepted_ms,
})

const CALLS = [
  ["thread_read", { thread: "dur-on-b" }],
  ["thread_send", { thread: "dur-on-b", message: "status?" }],
] as const

describe("a thread call to a device whose pair lane the relay refuses (#16024)", () => {
  test.each(CALLS)(
    "#given the relay refuses this device's pair lane toward b as too_old #when %s targets b's thread #then it answers pair_lane_refused with the lane and its last accepted record's age",
    async (tool, args) => {
      const a = account({ pairLane: refused(OBSERVED_MS - FIVE_DAYS_MS) })
      const { run } = surface(a.remote)
      const result = await run(tool, args)
      expect(result).toMatchObject({
        kind: "error",
        error: {
          code: "host_unavailable",
          details: {
            device: "b",
            reason: "pair_lane_refused",
            lane: "pair",
            relay_reason: "too_old",
            last_accepted_ms: OBSERVED_MS - FIVE_DAYS_MS,
            last_accepted_age_ms: FIVE_DAYS_MS,
            effect: "none",
          },
        },
      })
      if (result.kind !== "error") throw new Error("expected an error")
      expect(provenanceOf(result.error)?.id).toBe("relay.pair_lane_refused")
    },
  )

  test("#given the relay never accepted a record on that lane #when thread_read targets b's thread #then it answers pair_lane_refused with no age", async () => {
    const a = account({ pairLane: refused(null) })
    const { run } = surface(a.remote)
    const result = await run("thread_read", { thread: "dur-on-b" })
    if (result.kind !== "error") throw new Error("expected an error")
    expect(result.error.details).toEqual({
      device: "b",
      reason: "pair_lane_refused",
      lane: "pair",
      relay_reason: "too_old",
      effect: "none",
    })
    expect(provenanceOf(result.error)?.id).toBe("relay.pair_lane_refused_never_accepted")
  })
})
