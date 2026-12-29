/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { createCorpusRepo } from "./fixtures/reg007-corpus-helpers"
import { bundle } from "./fixtures/release-reconciler"
import { recordCommand } from "./fixtures/command-recorder"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

// A loaded macOS runner spent the whole test budget on starting git (#17704). Before, a step on an existing landing
// that dev had moved past started 69 git processes to generate and 57 to verify; the limits are half of that. Counted,
// not timed.
const LIMITS = { generate: 34, verify: 28 } as const

describe.skipIf(POSIX_WORKFLOW_ONLY)("release-state reconciler process count (#17704)", () => {
  test("#given an open landing that dev has moved past #when a step proves it again #then it starts at most half of the former git processes", async () => {
    // given
    const f = createCorpusRepo("5.1.180")
    f.add(17704)
    f.cut("5.1.181")
    f.sync(f.start)
    const init = f.wake(["v5.1.181"])
    init.step("generate")
    init.step("verify")
    await f.runWriteFast(init)
    f.put("input", "changed")
    f.put(bundle, "bundle changed 5.1.180\n")
    f.commit("bundle input changed")
    f.sync(f.start)
    const wake = f.wake(["v5.1.181"], [f.open("v5.1.181", 17704)])

    const gitCalls = recordCommand(join(f.root, "bin"), "git")
    // The stand-in for GitHub reads the bare repository with --git-dir, and the fixture clones each checkout.
    const count = (op: "generate" | "verify") => {
      const before = gitCalls().length
      wake.step(op)
      return gitCalls()
        .slice(before)
        .filter((call) => !call.startsWith("--git-dir") && !call.startsWith("clone ")).length
    }

    // when
    const counted = { generate: count("generate"), verify: count("verify") }

    // then
    expect(counted.generate).toBeLessThanOrEqual(LIMITS.generate)
    expect(counted.verify).toBeLessThanOrEqual(LIMITS.verify)
    expect(counted.verify).toBeGreaterThan(10)
  })
})
