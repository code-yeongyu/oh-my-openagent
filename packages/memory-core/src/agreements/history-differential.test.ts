import { expect, test } from "bun:test"
import { loadAdapter } from "./history-differential-adapter.test-support"
import { runDifferential, sweep } from "./history-differential-runner.test-support"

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

  test("§3.8 an unseen retirement cannot erase the wording the person dropped", () => {
    // given
    const adapter = loadAdapter()
    // when
    const result = sweep(adapter, 16814, 1, (failure) => console.error(JSON.stringify(failure)))
    // then
    expect(result.failed).toBe(0)
  })
}
