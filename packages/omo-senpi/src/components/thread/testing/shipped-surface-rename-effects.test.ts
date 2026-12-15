import { expect, test } from "bun:test"
import { sdkOn, type Cleanups } from "../address/testing/entries"
import { createTwoDevices, T } from "../address/testing/two-devices"

test.each([T.hereLive, T.hereSlash])(
  "a throwing local rename reaches its host once and never sends to another device: %s",
  async (thread) => {
    const fixture = createTwoDevices({ sessionFiles: true })
    const cleanups: Cleanups = [fixture.cleanup]
    let attempts = 0
    try {
      const sdk = sdkOn(fixture, cleanups, {
        onRename: () => {
          attempts++
        },
      })
      expect(await sdk.rename({ thread, name: "renamed" })).toMatchObject({
        kind: "error",
        error: { code: "internal_error" },
      })
      expect(attempts).toBe(1)
      expect(fixture.account.sent).toHaveLength(0)
    } finally {
      for (const cleanup of cleanups.reverse()) await cleanup()
    }
  },
)
