/// <reference types="bun-types" />

// Release/CI contract (#15542): the scheduled pinned macOS/Windows dispatch fires only when dev moved, never while a
// pinned run or an executing dev push run already covers the platforms, and only ever deletes finished pinned refs.
// Driven through the CLI that dev-pinned-platforms.yml runs.
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"

const cli = fileURLToPath(new URL("./dev-pinned-platforms.mjs", import.meta.url))
const dev = "a".repeat(40)
const older = `refs/heads/dev-platforms/${"b".repeat(40)}`
const running = `refs/heads/dev-platforms/${"c".repeat(40)}`

function decide(input: { pinned?: string[]; active?: string[]; executing?: number; devSha?: string }) {
  const result = spawnSync(
    "node",
    [
      cli,
      "--dev-sha",
      input.devSha ?? dev,
      "--pinned-refs",
      JSON.stringify(input.pinned ?? []),
      "--active-pinned-branches",
      JSON.stringify(input.active ?? []),
      "--executing-dev-push",
      String(input.executing ?? 0),
    ],
    { encoding: "utf8" },
  )
  return {
    status: result.status,
    stderr: result.stderr,
    decision: result.status === 0 ? JSON.parse(result.stdout) : null,
  }
}

describe("dev pinned platforms dispatch", () => {
  test("#given dev moved and nothing runs #then it dispatches on dev-platforms/<sha> and drops finished refs", () => {
    expect(decide({ pinned: [older] }).decision).toEqual({
      dispatch: true,
      reason: `dev moved to ${dev}`,
      ref: `refs/heads/dev-platforms/${dev}`,
      stale: [older],
    })
  })

  test.each([
    ["dev has not moved", { pinned: [`refs/heads/dev-platforms/${dev}`] }],
    ["a pinned run is still going", { pinned: [running], active: [running.slice("refs/heads/".length)] }],
    ["a dev push run is executing", { executing: 1 }],
  ])("#given %s #then it does not dispatch and keeps live refs", (_name, input) => {
    const { decision } = decide(input)
    expect(decision.dispatch).toBe(false)
    expect(decision.stale).not.toContain(running)
    expect(decision.stale).not.toContain(`refs/heads/dev-platforms/${dev}`)
  })

  test("#given a malformed dev sha #then it exits non-zero instead of deciding", () => {
    const refused = decide({ devSha: "dev" })
    expect(refused.status).not.toBe(0)
    expect(refused.stderr).toContain("40 hex")
  })
})
