/// <reference types="bun-types" />

import { describe, expect, test } from "bun:test"
import type { CiRun, Commit } from "./auto-revert-culprit.ts"
import { type CanaryPorts, findScopeMisses, missComment, type Os } from "./ci-scope-canary.ts"

const sha = (name: string) => name.padEnd(40, "0")
const merge = (name: string, pr: number): Commit => ({
  sha: sha(name),
  parents: [sha(`${name}p`), sha(`${name}s`)],
  message: `Merge pull request #${pr} from code-yeongyu/feature-${pr}\n\nfeat: change ${pr}`,
})

// dev: m3 (red) <- m2 <- m1 (green). m3 changed Windows-only code, m2 a lockfile.
const history = [merge("m3", 30), merge("m2", 20), merge("m1", 10)]
const runs: CiRun[] = [
  { id: 3, headSha: sha("m3"), conclusion: "failure" },
  { id: 1, headSha: sha("m1"), conclusion: "success" },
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
      return { paths: Object.keys(files), read: (path) => files[path], diff: () => undefined }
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

  test("#given a miss #then its comment carries the per-merge, per-OS marker that keeps it to one post", () => {
    const [miss] = findScopeMisses({ runId: 3, headSha: sha("m3"), ports: ports(["macos"]) }).misses
    if (miss === undefined) throw new Error("expected a miss")
    expect(missComment(miss, "https://example.invalid/run/3")).toContain(`<!-- ci-scope-canary:${sha("m3")}:macos -->`)
  })
})
