/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { DEFAULT_TEST_TIMEOUT_MS, useTestTimeout } from "../test-support/test-deadline"
import { recordCommand } from "./fixtures/command-recorder"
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

  test("#given a landing generated on the current dev #when generate and verify run #then each proves the cut on that base once (#17697)", () => {
    const f = releaseRepo("1.0.0")
    f.add(1)
    f.cut("1.0.1")
    f.add(2)
    f.sync(f.start)
    const wake = f.wake(["v1.0.1"])
    const gitCalls = recordCommand(join(f.root, "bin"), "git")
    // Each proof replays dev's release notes since the cut with one git log.
    const proofs = () => gitCalls().filter((call) => call.startsWith("log --first-parent --reverse ")).length

    wake.step("generate")
    expect(proofs()).toBe(1)
    wake.step("verify")
    expect(proofs()).toBe(2)
  })

  test("#given a landing with no PR yet #when write runs #then each remote read and write follows one lease check, not two (#17697)", () => {
    const f = releaseRepo("1.0.0")
    f.add(1)
    f.cut("1.0.1")
    f.sync(f.start)
    const wake = f.wake(["v1.0.1"])
    wake.step("generate")
    wake.step("verify")
    const gitCalls = recordCommand(join(f.root, "bin"), "git")
    wake.step("write")

    // Before the push, the PR lookup, the PR creation, the PR read and the arming.
    expect(gitCalls().filter((call) => call.startsWith("ls-remote origin "))).toHaveLength(5)
    expect(wake.calls()).toContain("pr merge 42 --merge --auto")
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
