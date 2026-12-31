import { expect, test } from "bun:test"
import { loadAdapter } from "./history-differential-adapter.test-support"
import { reference } from "./history-reference.test-support"
import { compareHistory, runDifferential, sweep } from "./history-differential-runner.test-support"

if (import.meta.main && !expect.getState().testPath) runDifferential()
else {
  test("§3.16 agrees with the independent operation set after every action and file arrival", () => {
    // given
    const adapter = loadAdapter()
    const seeds = 140
    // when
    const summary = sweep(adapter, 1, seeds, (failure) => console.error(JSON.stringify(failure)))
    // then
    expect(summary.failed).toBe(0)
  })

  test("§3.5 the count ceiling applies through migration, a breach and an ack", () => {
    // given
    const adapter = loadAdapter()
    const id = "abcdef0001"
    const row = { id, by: "agent", scope: "global", text: "X", n: 1_000_005, since: "1970-01-01" } as const
    // when
    const difference = compareHistory(adapter, reference(adapter.format), {
      label: "count ceiling",
      threshold: 2,
      limit: 3,
      steps: [
        { device: "a", action: { rows: [row], events: [] } },
        { device: "a", action: { op: "breach", id, message: "b", sent: 1 } },
        { device: "a", action: { op: "ack", id, clock: 4 } },
      ],
    })
    // then
    expect(difference).toBeUndefined()
  })

  test("§3.8 an unseen retirement cannot erase the wording the person dropped", () => {
    // given
    const adapter = loadAdapter()
    // when
    const result = sweep(adapter, 16814, 1, (failure) => console.error(JSON.stringify(failure)))
    // then
    expect(result.failed).toBe(0)
  })
}
