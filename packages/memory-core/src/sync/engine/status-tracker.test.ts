import { expect, test } from "bun:test"

import { GitCommandError } from "../../git/errors"
import { SyncCommitError } from "./adapters/git-sync-repo"
import { StatusTracker } from "./status-tracker"

// The warning names the cause chain it prints (#13689, #13694): a new cause under the same shown failure warns again.
test("an unknown failure whose cause changes class warns again", () => {
  // given
  const tracker = new StatusTracker(() => 0)
  expect(tracker.failed(new SyncCommitError("git commit failed (1): fatal: one"), "finish")).toBe(true)

  // when
  const changed = tracker.failed(new TypeError("x is not a function"), "finish")

  // then
  expect(changed).toBe(true)
})

test("a wrapped git error that changes its exit code under the same top error warns again", () => {
  // given
  const tracker = new StatusTracker(() => 0)
  const wrapped = (code: number) =>
    new Error("cycle failed", { cause: new GitCommandError(["commit", "-m", "x"], code, "", "fatal: x") })
  expect(tracker.failed(wrapped(1), "apply")).toBe(true)

  // when
  const changed = tracker.failed(wrapped(128), "apply")

  // then
  expect(changed).toBe(true)
})

test("the same cause failing again with different message text does not warn again", () => {
  // given
  const tracker = new StatusTracker(() => 0)
  expect(tracker.failed(new SyncCommitError("git commit failed (1): fatal: /memory/a.md"), "finish")).toBe(true)

  // when
  const changed = tracker.failed(new SyncCommitError("git commit failed (1): fatal: /memory/b.md"), "finish")

  // then
  expect(changed).toBe(false)
})

test("the same failure at another stage warns again", () => {
  // given
  const tracker = new StatusTracker(() => 0)
  expect(tracker.failed(new TypeError("boom"), "apply")).toBe(true)

  // when
  const changed = tracker.failed(new TypeError("boom"), "push")

  // then
  expect(changed).toBe(true)
})
