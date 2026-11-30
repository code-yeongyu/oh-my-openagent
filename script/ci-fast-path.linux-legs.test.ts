/// <reference types="bun-types" />

// Config contract (#15542): which ci.yml runs keep their Linux and macOS/Windows legs. A dev push drops both (the
// post-merge InstaBox run covers Linux for every landed dev head, the scheduled pinned dispatch covers macOS/Windows);
// that dispatch drops only Linux. Merge groups, master pushes and release dispatches keep everything, so required checks
// and the release proof never lose a leg.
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

describe("ci-mode linux legs", () => {
  test.each([
    {
      eventName: "push",
      ref: "refs/heads/dev",
      platforms: "all",
      linuxLegs: false,
      linuxHeavy: false,
      fullMatrix: false,
    },
    {
      eventName: "push",
      ref: "refs/heads/master",
      platforms: "all",
      linuxLegs: true,
      linuxHeavy: true,
      fullMatrix: true,
    },
    {
      eventName: "pull_request",
      ref: "refs/pull/1/merge",
      platforms: "all",
      linuxLegs: true,
      linuxHeavy: false,
      fullMatrix: false,
    },
    {
      eventName: "merge_group",
      ref: "refs/heads/gh-readonly-queue/dev/pr-1",
      platforms: "all",
      linuxLegs: true,
      linuxHeavy: true,
      fullMatrix: true,
    },
    {
      eventName: "workflow_dispatch",
      ref: "refs/heads/release-ci/abc-1-1",
      platforms: "all",
      linuxLegs: true,
      linuxHeavy: true,
      fullMatrix: true,
    },
    {
      eventName: "workflow_dispatch",
      ref: "refs/heads/dev-platforms/abc",
      platforms: "non-linux",
      linuxLegs: false,
      linuxHeavy: false,
      fullMatrix: true,
    },
  ] as const)(
    "#given $eventName on $ref with platforms=$platforms #then linuxLegs is $linuxLegs, linuxHeavy is $linuxHeavy and fullMatrix is $fullMatrix",
    ({ eventName, ref, platforms, linuxLegs, linuxHeavy, fullMatrix }) => {
      const mode = classifyCiMode({ ...base, eventName, ref, platforms })
      expect(mode.linuxLegs).toBe(linuxLegs)
      expect(mode.linuxHeavy).toBe(linuxHeavy)
      expect(mode.fullMatrix).toBe(fullMatrix)
    },
  )

  test("#given a web-only pull request #then the Linux legs stay on but run no heavy step", () => {
    const mode = classifyCiMode({
      ...base,
      eventName: "pull_request",
      changedPaths: ["packages/web/app/page.tsx"],
      mergeParentCount: 1,
    })
    expect(mode).toMatchObject({ linuxLegs: true, runHeavy: false, linuxHeavy: false })
  })

  test("#given an unknown --platforms value from the workflow #then the classifier exits non-zero instead of guessing", () => {
    const args = [
      "--event",
      "workflow_dispatch",
      "--message",
      "x",
      "--diff-available",
      "false",
      "--merge-parents",
      "1",
      "--platforms",
    ]
    const classifier = fileURLToPath(new URL("./ci-fast-path.mjs", import.meta.url))
    const refused = spawnSync("node", [classifier, ...args, "linux"], { input: "", encoding: "utf8" })
    expect(refused.status).not.toBe(0)
    expect(refused.stderr).toContain("platforms must be one of")
    const empty = spawnSync("node", [classifier, ...args, ""], { input: "", encoding: "utf8" })
    expect(JSON.parse(empty.stdout)).toMatchObject({ linuxLegs: true })
  })
})
