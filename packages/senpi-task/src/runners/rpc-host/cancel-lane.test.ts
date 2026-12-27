import { describe, expect, spyOn, test } from "bun:test"

import { bounded } from "./__fixtures__/cancel-lane"

describe("cancel-lane waits", () => {
  test("uses the completion event instead of installing a wall-clock timeout", async () => {
    const timer = spyOn(globalThis, "setTimeout").mockImplementation((() => {
      throw new Error("cancel-lane must not install a timing timeout")
    }) as unknown as typeof setTimeout)
    try {
      let resolveEvent!: (value: "host-event") => void
      const hostEvent = new Promise<"host-event">((resolve) => {
        resolveEvent = resolve
      })

      const waiting = bounded(hostEvent, "host event")
      resolveEvent("host-event")

      expect(await waiting).toBe("host-event")
    } finally {
      timer.mockRestore()
    }
  })
})
