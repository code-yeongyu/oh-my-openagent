/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import { bundle, releaseRepo } from "./fixtures/release-reconciler"
import { installStaleHeadHook } from "./fixtures/release-reconciler-gh"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"
import { write } from "./reconcile-release-state"
import {
  DEFAULT_HEAD_SYNC_DELAYS_MS,
  PrAutoMergeHeadMismatchError,
  PrHeadConvergenceError,
} from "./release-state-pr-head-sync"

function prepareForcePushRefresh() {
  const f = releaseRepo()
  f.add(1)
  f.cut("1.1.0", "1.1.0-0.beta")
  f.sync(f.start)
  const tags = ["v1.1.0"]

  const initial = f.wake(tags)
  initial.step("generate")
  initial.finish()
  const pr = f.open(tags[0])

  f.put("input", "b")
  f.put(bundle, "bundle b 1.0.0\n")
  f.commit("bundle input changed")
  f.sync(f.start)

  const refresh = f.wake(tags, [pr])
  refresh.step("generate")
  refresh.step("verify")
  return { f, pr, refresh, tag: tags[0] }
}

describe.skipIf(POSIX_WORKFLOW_ONLY)("release-state PR head convergence before arming auto-merge (#17615)", () => {
  test("#given PR headRefOid lags for 2 polls after force-push #when write runs #then it waits with bounded delays until convergence and arms auto-merge", async () => {
    const { f, pr, refresh, tag } = prepareForcePushRefresh()
    installStaleHeadHook(f.root, { staleHeadSha: pr.head.sha, staleHeadPolls: 2 })
    const sleeps: number[] = []

    await write(refresh.writerInventory, {
      cwd: refresh.writerDir,
      env: f.env,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })

    f.g("fetch", "-q", "origin")
    const head = f.open(tag).head.sha
    const calls = refresh.calls()
    expect(head).not.toBe(pr.head.sha)
    expect(sleeps).toEqual([...DEFAULT_HEAD_SYNC_DELAYS_MS.slice(0, 2)])
    expect(calls.match(/pr view 42 --json headRefOid --jq \.headRefOid/g)).toHaveLength(3)
    expect(calls).toContain("pr merge 42 --disable-auto")
    expect(calls).toContain(`pr merge 42 --merge --auto --match-head-commit ${head}`)
    expect(refresh.flags()).not.toContain("stale=true")
  })

  test("#given pr view already converged but enablePullRequestAutoMerge transiently reports head mismatch twice #when write runs #then it retries cleanly and arms on attempt 3", async () => {
    const { f, pr, refresh, tag } = prepareForcePushRefresh()
    installStaleHeadHook(f.root, { staleHeadSha: pr.head.sha, mergeHeadMismatchCount: 2 })
    const sleeps: number[] = []

    await write(refresh.writerInventory, {
      cwd: refresh.writerDir,
      env: f.env,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })

    f.g("fetch", "-q", "origin")
    const head = f.open(tag).head.sha
    const calls = refresh.calls()
    expect(sleeps).toEqual([...DEFAULT_HEAD_SYNC_DELAYS_MS.slice(0, 2)])
    expect(calls.match(/pr merge 42 --merge --auto --match-head-commit /g)).toHaveLength(3)
    expect(calls).toContain(`pr merge 42 --merge --auto --match-head-commit ${head}`)
    expect(refresh.flags()).not.toContain("stale=true")
  })

  test("#given PR headRefOid never converges after force-push #when retry ceiling is exceeded #then write fails loudly without silently skipping or arming", async () => {
    const { f, pr, refresh } = prepareForcePushRefresh()
    installStaleHeadHook(f.root, { staleHeadSha: pr.head.sha, staleHeadPolls: "forever" })
    const sleeps: number[] = []

    await expect(
      write(refresh.writerInventory, {
        cwd: refresh.writerDir,
        env: f.env,
        sleep: async (ms) => {
          sleeps.push(ms)
        },
      }),
    ).rejects.toThrow(PrHeadConvergenceError)

    const calls = refresh.calls()
    expect(sleeps).toEqual([...DEFAULT_HEAD_SYNC_DELAYS_MS])
    expect(calls.match(/pr view 42 --json headRefOid --jq \.headRefOid/g)).toHaveLength(
      DEFAULT_HEAD_SYNC_DELAYS_MS.length + 1,
    )
    expect(calls).not.toContain("pr merge 42 --merge --auto")
    expect(refresh.flags()).not.toContain("stale=true")
  })

  test("#given enablePullRequestAutoMerge keeps returning head mismatch past retry ceiling #when write runs #then it fails loudly with PrAutoMergeHeadMismatchError", async () => {
    const { f, pr, refresh } = prepareForcePushRefresh()
    installStaleHeadHook(f.root, { staleHeadSha: pr.head.sha, mergeHeadMismatchCount: "forever" })
    const sleeps: number[] = []

    await expect(
      write(refresh.writerInventory, {
        cwd: refresh.writerDir,
        env: f.env,
        sleep: async (ms) => {
          sleeps.push(ms)
        },
      }),
    ).rejects.toThrow(PrAutoMergeHeadMismatchError)

    const calls = refresh.calls()
    expect(sleeps).toEqual([...DEFAULT_HEAD_SYNC_DELAYS_MS])
    expect(calls.match(/pr merge 42 --merge --auto --match-head-commit /g)).toHaveLength(
      DEFAULT_HEAD_SYNC_DELAYS_MS.length + 1,
    )
    expect(refresh.flags()).not.toContain("stale=true")
  })

  test("#given enablePullRequestAutoMerge fails with a non-head-mismatch GraphQL error #when write runs #then it fails immediately without retrying", async () => {
    const { f, pr, refresh } = prepareForcePushRefresh()
    installStaleHeadHook(f.root, {
      staleHeadSha: pr.head.sha,
      mergeFatalError: "GraphQL: Pull request is not mergeable (enablePullRequestAutoMerge)\n",
    })
    const sleeps: number[] = []

    await expect(
      write(refresh.writerInventory, {
        cwd: refresh.writerDir,
        env: f.env,
        sleep: async (ms) => {
          sleeps.push(ms)
        },
      }),
    ).rejects.toThrow(/Pull request is not mergeable/)

    expect(sleeps).toEqual([])
    expect(refresh.calls().match(/pr merge 42 --merge --auto --match-head-commit /g)).toHaveLength(1)
    expect(refresh.flags()).not.toContain("stale=true")
  })

  test("#given dev advances while waiting for PR head convergence #when next attempt re-checks lease #then write flags stale and does not arm auto-merge", async () => {
    const { f, pr, refresh } = prepareForcePushRefresh()
    installStaleHeadHook(f.root, { staleHeadSha: pr.head.sha, staleHeadPolls: "forever" })
    const sleeps: number[] = []

    await write(refresh.writerInventory, {
      cwd: refresh.writerDir,
      env: f.env,
      sleep: async (ms) => {
        sleeps.push(ms)
        f.add(99)
        f.sync(f.start)
      },
    })

    expect(sleeps).toEqual([DEFAULT_HEAD_SYNC_DELAYS_MS[0]])
    expect(refresh.flags()).toContain("stale=true")
    expect(refresh.calls()).not.toContain("pr merge 42 --merge --auto")
  })
})
