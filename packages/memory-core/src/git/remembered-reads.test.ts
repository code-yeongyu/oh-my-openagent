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
  return { started, git: rememberObjectReads(exec), exec }
}

const id = (letter: string): string => letter.repeat(40)
/** A git whose `cat-file --batch` prints what git prints: a header and the bytes of each object, or `missing`. */
function objects(texts: Readonly<Record<string, string>>, bytes = true) {
  const asked: string[][] = []
  const exec: GitExec = {
    async run(_argv, options) {
      const ids = String(options.stdin).split("\n").filter(Boolean)
      asked.push(ids)
      const out = ids.map((name) => {
        const text = texts[name]
        return text === undefined ? `${name} missing\n` : `${name} blob ${Buffer.byteLength(text)}\n${text}\n`
      })
      const stdoutBytes = Buffer.from(out.join(""))
      return { code: 0, stdout: stdoutBytes.toString("utf8"), stderr: "", ...(bytes ? { stdoutBytes } : {}) }
    },
  }
  const git = rememberObjectReads(exec)
  const batch = (...ids: string[]) => git.run(["cat-file", "--batch"], at("/repo", { stdin: `${ids.join("\n")}\n` }))
  return { asked, exec, batch }
}

describe("rememberObjectReads", () => {
  test("#given validation and publication in one pass #when another pass begins #then only the first two share a reader", async () => {
    const { started, git, exec } = counting()
    const listing = ["ls-tree", "-r", "-z", "--full-tree", TIP]
    const publication = rememberObjectReads(git)
    const nextPass = rememberObjectReads(exec)

    const first = await git.run(listing, at("/repo"))
    expect(await publication.run(listing, at("/repo"))).toEqual(first)
    expect(await nextPass.run(listing, at("/repo"))).not.toEqual(first)
    expect(started).toHaveLength(2)
    expect(publication).toBe(git)
  })

  test("#given an ancestor query by full IDs #when Git returns an error or no #then only a later success is remembered", async () => {
    const codes = [128, 1, 0]
    let calls = 0
    const reader = rememberObjectReads({
      async run() {
        const code = codes[calls++]
        if (code === undefined) throw new Error("Unexpected read")
        return { code, stdout: "", stderr: "" }
      },
    })
    const query = () => reader.run(["merge-base", "--is-ancestor", BASE, TIP], at("/repo"))
    expect((await query()).code).toBe(128)
    expect((await query()).code).toBe(1)
    expect((await query()).code).toBe(0)
    expect((await query()).code).toBe(0)
    expect(calls).toBe(3)
  })

  test("#given a tree listing, a diff and an ancestor test by full id #when each is asked for again #then git starts once for each", async () => {
    const { started, git } = counting()
    const reads = [
      ["ls-tree", "-r", "-z", "--full-tree", TIP],
      ["diff", "--name-status", "-M", "-z", `${BASE}..${TIP}`, "--"],
      ["diff", "--no-renames", "--name-only", "-z", `${BASE}..${TIP}`, "--"],
      ["diff", "--raw", "--no-abbrev", "--no-renames", "-z", `${BASE}..${TIP}`, "--"],
      ["merge-base", "--is-ancestor", BASE, TIP],
      ["rev-list", "--reverse", `${BASE}..${TIP}`],
      ["rev-parse", "--verify", `${BASE}^{tree}`],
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
      [["rev-parse", "--verify", "HEAD^{tree}"], at("/repo")],
      [["rev-list", "--reverse", `${BASE}..HEAD`], at("/repo")],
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

  test("#given blobs asked for by id in overlapping batches #when a later batch names some again #then git reads only the new ones, asks again for a missing one, and every answer is what git would print", async () => {
    const texts = { [id("a")]: "one\ntwo\n", [id("b")]: "", [id("c")]: "a line with ü and\n\nan empty one" }
    const { asked, exec, batch } = objects(texts)
    const direct = (...ids: string[]) =>
      exec.run(["cat-file", "--batch"], at("/repo", { stdin: `${ids.join("\n")}\n` }))

    const first = await batch(id("a"), id("b"))
    const second = await batch(id("c"), id("a"), id("d"), id("a"))
    const third = await batch(id("b"), id("d"))

    expect(asked).toEqual([[id("a"), id("b")], [id("c"), id("d")], [id("d")]])
    expect(first.stdoutBytes).toEqual((await direct(id("a"), id("b"))).stdoutBytes)
    expect(second.stdoutBytes).toEqual((await direct(id("c"), id("a"), id("d"), id("a"))).stdoutBytes)
    expect(third.stdout).toBe((await direct(id("b"), id("d"))).stdout)
  })

  test("#given a git that gives no raw bytes, and a batch that names an object by path #when asked twice #then each request goes to git as it was asked", async () => {
    const { asked, batch } = objects({ [id("a")]: "one\n" }, false)
    const named = objects({ [`${id("a")}:notes/a.md`]: "one\n" })

    const answers = [await batch(id("a")), await batch(id("a"))]
    await named.batch(`${id("a")}:notes/a.md`)
    await named.batch(`${id("a")}:notes/a.md`)

    expect(asked).toEqual([[id("a")], [id("a")]])
    expect(answers.map((answer) => answer.stdout)).toEqual(
      Array.from({ length: 2 }, () => `${id("a")} blob 4\none\n\n`),
    )
    expect(named.asked).toHaveLength(2)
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
