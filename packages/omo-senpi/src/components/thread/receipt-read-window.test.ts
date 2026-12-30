import { expect, test } from "bun:test"
import { createTwoDevices, T } from "./address/testing/two-devices"

test.each(["max_bytes", "limit_bytes", "bytes"])(
  "a registered receipt read refuses transcript budget %s rather than discarding it",
  async (field) => {
    const world = createTwoDevices()
    try {
      const result = await world.run("thread_read", { thread: T.bLive, delivery_id: "one", [field]: 128 })
      expect(result).toMatchObject({
        kind: "error",
        error: { code: "invalid_arguments", details: { field: "max_bytes", conflicts_with: "delivery_id" } },
      })
      expect(world.account.sent).toHaveLength(0)
      expect(world.account.listings).toEqual({ all: 0, device: 0 })
    } finally {
      await world.cleanup()
    }
  },
)
