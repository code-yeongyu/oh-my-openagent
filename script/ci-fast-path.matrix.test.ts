/// <reference types="bun-types" />

// One CI rule (#16077): a pull request runs the Linux legs; every push and dispatch runs Linux, macOS and Windows. No
// label, PR body line or branch name changes that, so the classifier takes none of them.
import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { classifyCiMode } from "./ci-fast-path.mjs"

const base = {
  headCommitMessage: "Merge pull request #1 from code-yeongyu/x",
  changedPaths: ["packages/utils/src/a.ts"],
  diffAvailable: true,
  mergeParentCount: 2,
}

describe("ci-mode OS matrix", () => {
  test.each([
    { eventName: "pull_request", fullMatrix: false },
    { eventName: "push", fullMatrix: true },
    { eventName: "workflow_dispatch", fullMatrix: true },
  ] as const)(
    "#given $eventName #then fullMatrix is $fullMatrix and the heavy legs run",
    ({ eventName, fullMatrix }) => {
      expect(classifyCiMode({ ...base, eventName })).toMatchObject({ fullMatrix, runHeavy: true })
    },
  )

  test("#given a web-only pull request #then no heavy step runs", () => {
    const mode = classifyCiMode({
      ...base,
      eventName: "pull_request",
      changedPaths: ["packages/web/app/page.tsx"],
      mergeParentCount: 1,
    })
    expect(mode).toMatchObject({ runHeavy: false, fullMatrix: false })
  })

  test.each(["push", "workflow_dispatch"])("#given a docs-only %s #then all three platforms run", (eventName) => {
    expect(classifyCiMode({ ...base, eventName, changedPaths: ["docs/install.md"] })).toMatchObject({
      fullMatrix: true,
      runHeavy: true,
    })
  })

  test("#given the former label, body line and release-state branch flags #then a pull request still stays on Linux", () => {
    const classifier = fileURLToPath(new URL("./ci-fast-path.mjs", import.meta.url))
    const result = spawnSync(
      "node",
      [
        classifier,
        ...["--event", "pull_request", "--message", "x", "--diff-available", "true", "--merge-parents", "2"],
        ...["--labels", '["ci:full-matrix"]', "--head-ref", "release/v9.9.9-source-state", "--platforms", "all"],
      ],
      { input: "crates/omo/src/lib.rs\0", encoding: "utf8" },
    )
    expect(result.status, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({
      generatedReleasePush: false,
      webOnly: false,
      runHeavy: true,
      fullMatrix: false,
      runtimeTouching: true,
    })
  })
})
