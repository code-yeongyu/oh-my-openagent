/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import type { CiRun, Commit } from "./auto-revert-culprit.ts"
import {
  type CanaryPorts,
  type CommentPort,
  findScopeMisses,
  missComment,
  type Os,
  reportScopeMisses,
  type ScopeMiss,
} from "./ci-scope-canary.ts"

const sha = (name: string) => name.padEnd(40, "0")
const merge = (name: string, pr: number): Commit => ({
  sha: sha(name),
  parents: [sha(`${name}p`), sha(`${name}s`)],
  message: `Merge pull request #${pr} from code-yeongyu/feature-${pr}\n\nfeat: change ${pr}`,
})

// dev: m3 (red) <- m2 <- m1 (green). m3 changed Windows-only code, m2 a lockfile.
const history = [merge("m3", 30), merge("m2", 20), merge("m1", 10)]
const runs: CiRun[] = [
  { id: 3, headSha: sha("m3"), conclusion: "failure", attempt: 2 },
  { id: 1, headSha: sha("m1"), conclusion: "success", attempt: 1 },
]
const changes: Record<string, Record<string, string>> = {
  [sha("m3")]: { "packages/utils/src/shell.ts": "export const shell = 'powershell'\n" },
  [sha("m2")]: { "bun.lock": "{}\n" },
}

function ports(failed: readonly Os[]): CanaryPorts {
  return {
    history: () => history,
    platformRuns: () => runs,
    legsRan: () => true,
    failedOs: () => failed,
    change: (commit) => {
      const files = changes[commit.sha] ?? {}
      return {
        paths: Object.keys(files),
        read: (path) => files[path],
        diff: (path) => (path === "packages/utils/src/shell.ts" ? "@@ -0,0 +1 @@\n+" + files[path] : undefined),
      }
    },
  }
}

describe("CI scope canary (#16737)", () => {
  test("#given a platform run red on macOS #then each merge in the range whose PR CI skipped macOS is named", () => {
    const { misses } = findScopeMisses({ runId: 3, headSha: sha("m3"), ports: ports(["macos"]) })
    expect(misses.map(({ pr, os }) => ({ pr, os }))).toEqual([{ pr: 30, os: "macos" }])
    expect(misses[0]?.reason).toBe("no changed path needs macOS")
  })

  test("#given a platform run red on Windows #then no merge is named, because every PR in the range ran Windows", () => {
    expect(findScopeMisses({ runId: 3, headSha: sha("m3"), ports: ports(["windows"]) }).misses).toEqual([])
  })

  test("#given a red run whose failed jobs are all Linux #then nothing is named", () => {
    const result = findScopeMisses({ runId: 3, headSha: sha("m3"), ports: ports([]) })
    expect(result.misses).toEqual([])
    expect(result.note).toContain("no macOS or Windows leg")
  })

  // A store of comments by issue or pull-request number, as GitHub's issue-comments API keeps them for both kinds.
  function commentStore(): CommentPort & { readonly posted: Map<number, string[]> } {
    const posted = new Map<number, string[]>()
    return {
      posted,
      commented: (target, marker) => (posted.get(target) ?? []).some((body) => body.includes(marker)),
      post: (target, body) => void posted.set(target, [...(posted.get(target) ?? []), body]),
    }
  }

  test("#given two missed PRs #then each PR and the tracking issue get one comment per miss, and a second run posts nothing", () => {
    const misses: ScopeMiss[] = [
      { pr: 30, merge: sha("m3"), os: "macos", reason: "no changed path needs macOS", paths: ["a.ts"] },
      { pr: 20, merge: sha("m2"), os: "windows", reason: "no changed path needs Windows", paths: ["b.ts"] },
    ]
    const comments = commentStore()
    const run = () => reportScopeMisses({ misses, runUrl: "https://example.invalid/run/3", tracking: 16737, comments })
    expect(run()).toHaveLength(2)
    expect([...comments.posted].map(([target, bodies]) => [target, bodies.length]).sort()).toEqual([
      [16737, 2],
      [20, 1],
      [30, 1],
    ])
    run()
    expect(comments.posted.get(16737)).toHaveLength(2)
    expect(comments.posted.get(30)).toHaveLength(1)
  })

  test("#given a miss #then its comment carries the per-merge, per-OS marker that keeps it to one post", () => {
    const [miss] = findScopeMisses({ runId: 3, headSha: sha("m3"), ports: ports(["macos"]) }).misses
    if (miss === undefined) throw new Error("expected a miss")
    expect(missComment(miss, "https://example.invalid/run/3")).toContain(`<!-- ci-scope-canary:${sha("m3")}:macos -->`)
  })
})
