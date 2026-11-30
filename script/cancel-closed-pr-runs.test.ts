/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { runsToCancel } from "../.github/scripts/cancel-closed-pr-runs.mjs"

const pr = { number: 7, headRef: "feat/x", headRepo: "code-yeongyu/oh-my-openagent", selfRunId: 1 }
const run = (id: number, overrides: Record<string, unknown> = {}) => ({
  id,
  event: "pull_request",
  head_branch: "feat/x",
  head_repository: { full_name: "code-yeongyu/oh-my-openagent" },
  pull_requests: [{ number: 7 }],
  ...overrides,
})

describe("#given the unfinished runs on a closed pull request's head branch", () => {
  test("#then only that pull request's own PR-event runs are cancelled", () => {
    const runs = [
      run(10),
      run(11, { event: "pull_request_target", pull_requests: [] }),
      run(1),
      run(12, { event: "push" }),
      run(13, { head_branch: "feat/y" }),
      run(14, { head_repository: { full_name: "someone/fork" } }),
      run(15, { pull_requests: [{ number: 8 }] }),
    ]
    expect(runsToCancel(runs, pr).map((r) => r.id)).toEqual([10, 11])
  })
})
