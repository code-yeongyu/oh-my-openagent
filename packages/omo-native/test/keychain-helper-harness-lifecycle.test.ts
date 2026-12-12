import { describe, expect, test } from "bun:test"
import { readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { createHarness, type HarnessBinaries, harnessLifecycle } from "./keychain-helper.test-support"

// The keychain suites' setup/teardown contract (#11607): a macOS run whose setup hook failed reported a teardown TypeError
// instead of the setup's error and left its omo-keychain-helper-* directory behind. The build step is injected so the
// contract is checked on every platform; the real build runs in the darwin suites that use this lifecycle.
const harnessDirs = () => readdirSync(tmpdir()).filter((entry) => entry.startsWith("omo-keychain-helper-"))

function deferredBuild() {
  let fail: (error: Error) => void = () => {}
  const build = new Promise<HarnessBinaries>((_, reject) => {
    fail = reject
  })
  return { build: () => build, fail }
}

describe("keychain test harness lifecycle (#11607)", () => {
  test("#given a setup that fails #when setup and teardown run #then both report the setup's own error and no harness directory is left", async () => {
    const before = harnessDirs()
    const buildError = new Error("injected: clang failed building the keychain helper")
    const lifecycle = harnessLifecycle(() => createHarness(() => Promise.reject(buildError)))

    await expect(lifecycle.setup()).rejects.toBe(buildError)
    await expect(lifecycle.dispose()).rejects.toBe(buildError)
    expect(harnessDirs()).toEqual(before)
  })

  test("#given a setup hook that timed out with setup still running #when teardown runs #then it waits for setup and reports its error with no directory left", async () => {
    const before = harnessDirs()
    const { build, fail } = deferredBuild()
    const lifecycle = harnessLifecycle(() => createHarness(build))
    const abandonedSetup = lifecycle.setup().catch((error: unknown) => error)

    const teardown = lifecycle.dispose()
    expect(harnessDirs()).toHaveLength(before.length + 1)
    const buildError = new Error("injected: a cold toolchain finished after the hook bound")
    fail(buildError)

    await expect(teardown).rejects.toBe(buildError)
    expect(await abandonedSetup).toBe(buildError)
    expect(harnessDirs()).toEqual(before)
  })

  test("#given a block that never set up #when teardown runs #then it has nothing to dispose", async () => {
    expect(await harnessLifecycle(() => Promise.reject(new Error("never called"))).dispose()).toBeUndefined()
  })
})
