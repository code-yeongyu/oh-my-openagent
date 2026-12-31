import { describe, expect, test } from "bun:test"

import type { GitExec, GitExecOptions } from "./exec"
import { rememberObjectReads } from "./remembered-reads"

const BASE = "a".repeat(40)
const TIP = "b".repeat(40)
const at = (cwd: string, extra: Partial<GitExecOptions> = {}): GitExecOptions => ({ cwd, timeoutMs: 1_000, ...extra })

function counting(fail: (argv: readonly string[]) => boolean = () => false) {
  const started: string[] = []
  const exec: GitExec = {
    async run(argv) {
      started.push(argv.join(" "))
      if (fail(argv)) throw new Error("git timed out")
      return { code: 0, stdout: `answer ${started.length}`, stderr: "" }
    },
  }
  return { started, git: rememberObjectReads(exec) }
}

describe("rememberObjectReads", () => {
  test("#given a tree listing, a diff and an ancestor test by full id #when each is asked for again #then git starts once for each", async () => {
    const { started, git } = counting()
    const reads = [
      ["ls-tree", "-r", "-z", "--full-tree", TIP],
      ["diff", "--name-status", "-M", "-z", `${BASE}..${TIP}`, "--"],
      ["diff", "--no-renames", "--name-only", "-z", `${BASE}..${TIP}`, "--"],
      ["merge-base", "--is-ancestor", BASE, TIP],
      ["-c", "log.showSignature=false", "-c", "log.follow=false", "log", "--format=%B", `${BASE}..${TIP}`],
    ]

    const first = await Promise.all(reads.map((argv) => git.run(argv, at("/repo"))))
    const second = await Promise.all(reads.map((argv) => git.run(argv, at("/repo"))))

    expect(started).toHaveLength(reads.length)
    expect(second).toEqual(first)
  })

  test("#given reads that depend on more than the named objects #when each is asked for again #then git starts every time", async () => {
    const { started, git } = counting()
    const reads: (readonly [readonly string[], GitExecOptions])[] = [
      [["ls-tree", "-r", "-z", "--full-tree", "HEAD"], at("/repo")],
      [["rev-parse", "--verify", "HEAD"], at("/repo")],
      [["status", "--porcelain"], at("/repo")],
      [["diff", "--no-renames", "--name-only", "-z", TIP, "--"], at("/repo")],
      [["diff", "--no-renames", "--name-only", "-z", `${BASE}..${TIP}`, "--", "system/agreements.md"], at("/repo")],
      [["cat-file", "--batch"], at("/repo", { stdin: `${TIP}\n` })],
      [["ls-tree", "-r", "-z", "--full-tree", TIP], at("/repo", { indexFile: "/repo/.git/other-index" })],
    ]

    for (const [argv, options] of [...reads, ...reads]) await git.run(argv, options)

    expect(started).toHaveLength(reads.length * 2)
  })

  test("#given the same listing in two repositories #when both are asked #then each repository answers for itself", async () => {
    const { started, git } = counting()
    const argv = ["ls-tree", "-r", "-z", "--full-tree", TIP]

    const [one, other] = [await git.run(argv, at("/one")), await git.run(argv, at("/other"))]

    expect(started).toHaveLength(2)
    expect(one.stdout).not.toBe(other.stdout)
  })

  test("#given a read that could not run #when it is asked for again #then git starts again", async () => {
    let failing = true
    const { started, git } = counting(() => failing)
    const argv = ["ls-tree", "-r", "-z", "--full-tree", TIP]

    await expect(git.run(argv, at("/repo"))).rejects.toThrow("git timed out")
    failing = false
    const answer = await git.run(argv, at("/repo"))

    expect(started).toHaveLength(2)
    expect(answer.code).toBe(0)
  })
})
