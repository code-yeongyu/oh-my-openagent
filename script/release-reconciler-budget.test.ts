/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { DEFAULT_TEST_TIMEOUT_MS, useTestTimeout } from "../test-support/test-deadline"
import { releaseRepo } from "./fixtures/release-reconciler"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

describe.skipIf(POSIX_WORKFLOW_ONLY)("release-reconciler fixture budget and macOS ETIMEDOUT guard (#17589)", () => {
  test("#given a real git repo created by releaseRepo #when configured #then it disables APFS fsync and template copies and completes a full wake cleanly", () => {
    const f = releaseRepo("1.0.0")
    expect(f.g("config", "--get", "core.fsync")).toBe("none")
    expect(f.g("config", "--get", "init.templateDir")).toBe("")

    f.add(1)
    f.cut("1.0.1")
    f.sync(f.start)
    const wake = f.wake(["v1.0.1"])
    wake.step("generate")
    expect(wake.finish()).toContain("pr create --base dev --head release/v1.0.1-source-state")
  })

  test("#given the test deadline is already exhausted #when releaseRepo attempts to spawn a child #then it fails fast with a budget diagnostic instead of spawning with timeout=1 and throwing raw ETIMEDOUT", () => {
    const f = releaseRepo("1.0.0")
    f.add(1)
    f.cut("1.0.1")
    f.sync(f.start)
    const wake = f.wake(["v1.0.1"])
    useTestTimeout(0)
    try {
      expect(() => wake.step("generate")).toThrow(/test budget exhausted/)
    } finally {
      useTestTimeout(DEFAULT_TEST_TIMEOUT_MS)
    }
  })
})
