import { expect, spyOn, test } from "bun:test"
import { effectiveLog } from "./effective-log"
import { declineHistory } from "./effective-log.test-support"
import * as proposal from "./proposal"
import * as fields from "./row-fields"

for (const size of [2304, 20000]) {
  for (const declines of [100, 1000]) {
    test(`unrelated rules avoid comparisons in ${size} operations with ${declines} declines`, () => {
      // given
      const ops = declineHistory(size, declines)
      const matches = Math.min(declines, Math.ceil((size - 2 * declines) / 4))
      const instruction = spyOn(proposal, "sameInstruction")
      const message = spyOn(proposal, "sameProposal")
      const decode = spyOn(fields, "decode")
      try {
        // when
        const view = effectiveLog(ops)
        const comparisons = instruction.mock.calls.length + message.mock.calls.length
        // then
        expect(view.hidden.size).toBe(matches)
        expect(view.closed.size).toBe(declines)
        expect(instruction.mock.calls.length).toBeGreaterThan(0)
        expect(message.mock.calls.length).toBeGreaterThan(0)
        expect(comparisons).toBeLessThanOrEqual(declines + matches)
        expect(decode.mock.calls.length).toBeLessThanOrEqual(size - declines - matches)
      } finally {
        instruction.mockRestore()
        message.mockRestore()
        decode.mockRestore()
      }
    })
  }
}
