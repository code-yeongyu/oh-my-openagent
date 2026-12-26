import { describe, expect, spyOn, test } from "bun:test"

import type { SentinelEvent } from "./summary.ts"
import { cleanRun } from "./summary-fixture.ts"
import { withSentinel } from "./with-sentinel.ts"

async function printed(events: readonly SentinelEvent[]): Promise<string[]> {
  const log = spyOn(console, "log").mockImplementation(() => {})
  try {
    const session = {
      segment: async (act: () => Promise<void>) => {
        await act()
        return [...events]
      },
    }
    await withSentinel("probe", async () => undefined, { session, windowMs: 0 })
    return log.mock.calls.map((call) => call.join(" "))
  } finally {
    log.mockRestore()
  }
}

describe("the SENTINEL line of a trial", () => {
  test("prints every fault of an invalid trial", async () => {
    const [line, ...more] = await printed(
      cleanRun([
        { t: 1_500, kind: "fault", signal: "clipboard", detail: "change count unreadable" },
        { t: 1_600, kind: "fault", signal: "space", detail: "active Space unreadable" },
      ]),
    )
    expect(more).toEqual([])
    expect(line).toStartWith("SENTINEL probe verdict=invalid ")
    expect(line).toEndWith(' faults=["clipboard: change count unreadable","space: active Space unreadable"]')
  })

  test("has no fault list when the trial is judged", async () => {
    const [line] = await printed(cleanRun())
    expect(line).toStartWith("SENTINEL probe verdict=clean ")
    expect(line).not.toContain("faults=")
  })
})
