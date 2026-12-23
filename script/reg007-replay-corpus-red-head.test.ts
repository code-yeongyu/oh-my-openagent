/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { createCorpusRepo } from "./fixtures/reg007-corpus-helpers"
import recorded from "./fixtures/reg007-occ15-checks.json"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

type Recorded = (typeof recorded.contexts)[number]
type Contexts = (Omit<Recorded, "conclusion" | "startedAt"> & { conclusion: string | null; startedAt: string | null })[]

const TAG = "v5.1.184"
const TAGS = [TAG]

// The landing of v5.1.184 is open and armed, and dev then moves without changing a file the landing rebuilds.
async function keptLanding() {
  const f = createCorpusRepo("5.1.183")
  f.add(17741)
  const stamp = f.cut("5.1.184")
  f.sync(f.start)
  const first = f.wake(TAGS)
  first.step("generate")
  first.step("verify")
  await f.runWriteFast(first)
  const kept = f.open(TAG, 42).head.sha
  const moveDev = (path: string) => {
    f.put(path, "moved\n")
    f.commit(path)
    return f.sync(f.start)
  }
  async function refresh(contexts: Contexts) {
    const pr = f.open(TAG)
    const run = f.wake(TAGS, [{ ...pr, checks: { oid: pr.head.sha, contexts } }])
    run.step("generate")
    run.step("verify")
    await f.runWriteFast(run)
    return { calls: run.calls(), head: f.open(TAG).head.sha }
  }
  return { ...f, stamp, kept, moveDev, refresh }
}

// "Re-run failed jobs": the shard runs again, and GitHub keeps the red required check that needs it until it is done.
const rerun: Contexts = recorded.contexts.map((context) => ({
  ...context,
  ...(context.name === "test-linux (remainder-1)" ? { status: "IN_PROGRESS", conclusion: null } : {}),
  checkSuite: { status: "PENDING" },
}))

describe.skipIf(POSIX_WORKFLOW_ONLY)("REG-007 real git-repo replay corpus: occurrence 15 (#17615)", () => {
  test("#occ15 (#17743, v5.1.184) required check red on the kept head, dev moves with the fix -> the new landing is pushed and armed", async () => {
    const f = await keptLanding()
    const base = f.moveDev("host-session-end-same-generation.real-host.test.ts")

    const pushed = await f.refresh(recorded.contexts)
    expect(f.g("show", "-s", "--format=%P", pushed.head)).toBe(`${base} ${f.stamp}`)
    expect(pushed.calls).toContain(`pr merge 42 --merge --auto --match-head-commit ${pushed.head}`)
  })

  test("#occ15 required check red, dev still at the head's first parent -> one push per dev commit, so the head stays", async () => {
    const f = await keptLanding()
    const { head, calls } = await f.refresh(recorded.contexts)
    expect(head).toBe(f.kept)
    expect(calls).toBe("")
  })

  test.each<[string, Contexts]>([
    ["the failed jobs run again behind the red required check", rerun],
    [
      "only a check that is not required is red",
      recorded.contexts.filter((c) => !c.isRequired || c.conclusion === "SUCCESS"),
    ],
    ["every required check is green", recorded.contexts.filter((c) => c.conclusion === "SUCCESS")],
    ["no check has reported", []],
  ])("#occ15 %s -> dev moves and the head stays", async (_name, contexts) => {
    const f = await keptLanding()
    f.moveDev("unrelated.ts")
    const { head, calls } = await f.refresh(contexts)
    expect(head).toBe(f.kept)
    expect(calls).toBe("")
  })
})
