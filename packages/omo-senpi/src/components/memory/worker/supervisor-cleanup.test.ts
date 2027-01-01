import { expect, jest, test } from "bun:test"
import { existsSync } from "node:fs"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { writeRunJsonAtomic } from "./run-artifacts"
import { withSlotHarness } from "./supervisor-slot.test-support"

test("#given a failed body and a surviving process #when cleanup fails #then the first error and pid remain visible", async () => {
  const bodyError = new Error("original assertion failed")
  const now = Date.now()
  const clock = jest.spyOn(Date, "now").mockReturnValue(now)
  let root: string | undefined
  try {
    const result = withSlotHarness(3_000, async (harness) => {
      root = harness.root
      const run = await harness.makeRun("surviving-supervisor")
      await writeRunJsonAtomic(join(run.runDir, "ledger.json"), { pid: process.pid })
      // Exhaust the existing budget without sleeping or terminating the test process.
      clock.mockReturnValue(now + 3_000)
      throw bodyError
    })
    await expect(result).rejects.toMatchObject({
      cause: bodyError,
      errors: [
        bodyError,
        expect.objectContaining({
          message: expect.stringContaining(`supervisor pid ${process.pid}`),
        }),
      ],
    })
    if (root === undefined) throw new Error("harness did not create its root")
    expect(existsSync(root)).toBe(true)
  } finally {
    clock.mockRestore()
    if (root !== undefined) await rm(root, { recursive: true, force: true })
  }
})
