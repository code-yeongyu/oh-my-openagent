/// <reference types="bun-types" />

// Release/CI contract (#15542): a red macOS/Windows leg on the scheduled pinned dev run is bisected by re-running only
// that leg on midpoint merges until one merge is named on the ci:platform-red issue; every scheduled call is
// idempotent. The controller runs against recorded GitHub answers and a real git history.
import { afterAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createBisect } from "./platform-red-bisect.mjs"
import { bisectBranch, legOf, narrow, parseBisectBranch, planStep } from "./platform-red-bisect-plan.mjs"

const sha = (digit: string) => digit.repeat(40)
const root = mkdtempSync(join(tmpdir(), "platform-red-bisect-"))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let repos = 0

describe("bisect planning", () => {
  test("#given a range of several merges #then the midpoint is tested and the step branch carries the range", () => {
    const merges = [sha("1"), sha("2"), sha("3"), sha("4")]
    expect(planStep("test-windows-1", sha("0"), sha("4"), merges)).toEqual({
      kind: "test",
      mid: sha("2"),
      branch: `dev-bisect/test-windows-1/${sha("0")}-${sha("4")}`,
    })
    expect(parseBisectBranch(bisectBranch("test-windows-1", sha("0"), sha("4")))).toEqual({
      leg: "test-windows-1",
      good: sha("0"),
      bad: sha("4"),
    })
  })

  test("#given one merge left #then it is named", () => {
    expect(planStep("macos-combined-1", sha("0"), sha("1"), [sha("1")])).toEqual({ kind: "culprit", sha: sha("1") })
  })

  test("#given a step outcome #then green moves the good end and red moves the bad end", () => {
    expect(narrow({ good: sha("0"), bad: sha("4") }, sha("2"), "success")).toEqual({ good: sha("2"), bad: sha("4") })
    expect(narrow({ good: sha("0"), bad: sha("4") }, sha("2"), "failure")).toEqual({ good: sha("0"), bad: sha("2") })
    expect(() => narrow({ good: sha("0"), bad: sha("4") }, sha("2"), "cancelled")).toThrow()
  })

  test("#given check-run names #then only runnable macOS/Windows jobs map to a leg", () => {
    expect(legOf("test-windows-1 (a)")).toBe("test-windows-1")
    expect(legOf("senpi-tests-windows (one)")).toBe("senpi-tests-windows")
    expect(legOf("test (windows-latest, 1/2)")).toBeUndefined()
    expect(parseBisectBranch(`dev-bisect/lint/${sha("0")}-${sha("1")}`)).toBeUndefined()
  })
})

function devHistory(count: number) {
  const repo = join(root, String(repos++))
  mkdirSync(repo)
  const git = (args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" })
  git(["init", "-q", "-b", "dev"])
  const shas: string[] = []
  for (let index = 0; index < count; index++) {
    writeFileSync(join(repo, "f"), `${index}\n`)
    git(["add", "f"])
    git(["commit", "-qm", `merge ${index}`])
    shas.push(git(["rev-parse", "HEAD"]).trim())
  }
  return { shas, git: (args: string[]) => (args[0] === "fetch" ? "" : git(args)) }
}

type Job = { readonly name: string; readonly conclusion: string }
interface Fake {
  readonly runs: {
    id: number
    head_branch: string
    head_sha: string
    status: string
    conclusion: string
    created_at: string
    html_url: string
  }[]
  readonly jobs: Record<number, Job[]>
  readonly refs: string[]
  readonly issueText: string
  readonly calls: string[][]
}

function fakeGh(fake: Fake) {
  return (args: string[]): string => {
    fake.calls.push(args)
    if (args[0] === "issue" && args[1] === "list") return JSON.stringify([{ number: 17 }])
    if (args[0] === "issue" && args[1] === "view") return fake.issueText
    if (args[0] === "issue") return ""
    const path = args.find((arg) => arg.startsWith("repos/")) ?? ""
    if (args.includes("--method")) return "{}"
    if (path.includes("/actions/workflows/ci.yml/runs")) return JSON.stringify({ workflow_runs: fake.runs })
    const jobs = /actions\/runs\/(\d+)\/jobs/.exec(path)
    if (jobs) return JSON.stringify({ jobs: fake.jobs[Number(jobs[1])] ?? [] })
    if (path.includes("/pulls")) return JSON.stringify([{ number: 15708, merged_at: "x", user: { login: "author" } }])
    if (path.includes("matching-refs")) return JSON.stringify(fake.refs.map((ref) => ({ ref: `refs/heads/${ref}` })))
    throw new Error(`unexpected gh ${args.join(" ")}`)
  }
}

const now = Date.parse("2026-11-30T12:00:00Z")
const run = (id: number, head_branch: string, head_sha: string, conclusion: string, hour: number) => ({
  id,
  head_branch,
  head_sha,
  status: "completed",
  conclusion,
  created_at: `2026-11-30T${String(hour).padStart(2, "0")}:00:00Z`,
  html_url: `https://run/${id}`,
})

describe("bisect controller", () => {
  test("#given a newly red leg on a pinned run after a green one #then only that leg is dispatched on the midpoint merge", () => {
    const { shas, git } = devHistory(6)
    const fake: Fake = {
      runs: [
        run(2, `dev-platforms/${shas[5]}`, shas[5] ?? "", "failure", 10),
        run(1, `dev-platforms/${shas[0]}`, shas[0] ?? "", "success", 8),
      ],
      jobs: {
        2: [
          { name: "test-windows-1 (a)", conclusion: "failure" },
          { name: "test (windows-latest, 1/2)", conclusion: "failure" },
        ],
        1: [{ name: "test-windows-1 (a)", conclusion: "success" }],
      },
      refs: [],
      issueText: "",
      calls: [],
    }
    createBisect({ repo: "o/p", gh: fakeGh(fake), git, now })
    const dispatch = fake.calls.find((args) => args.some((arg) => arg.endsWith("/dispatches")))
    expect(dispatch).toContain(`ref=dev-bisect/test-windows-1/${shas[0]}-${shas[5]}`)
    expect(dispatch).toContain("inputs[only_job]=test-windows-1")
    expect(fake.calls.find((args) => args.includes(`sha=${shas[3]}`))).toBeDefined()
    expect(fake.calls.filter((args) => args.some((arg) => arg.endsWith("/dispatches")))).toHaveLength(1)
  })

  test("#given the last step left one merge #then that merge and its PR author are named once on the issue", () => {
    const { shas, git } = devHistory(3)
    const branch = `dev-bisect/test-windows-1/${shas[0]}-${shas[2]}`
    const fake: Fake = {
      runs: [run(5, branch, shas[1] ?? "", "success", 11)],
      jobs: { 5: [{ name: "test-windows-1 (a)", conclusion: "success" }] },
      refs: [branch],
      issueText: "",
      calls: [],
    }
    createBisect({ repo: "o/p", gh: fakeGh(fake), git, now })
    const comment = fake.calls.find((args) => args[0] === "issue" && args[1] === "comment")
    expect(comment?.at(-1)).toContain(`the merge that turned it red is \`${shas[2]}\` (#15708 by @author)`)
    expect(fake.calls.some((args) => args.includes("DELETE"))).toBe(true)

    const again: Fake = { ...fake, issueText: comment?.at(-1) ?? "", calls: [] }
    createBisect({ repo: "o/p", gh: fakeGh(again), git, now })
    expect(again.calls.some((args) => args[0] === "issue" && args[1] === "comment")).toBe(false)
  })

  test("#given a finished step whose successor already runs #then nothing is dispatched again", () => {
    const { shas, git } = devHistory(6)
    const first = `dev-bisect/test-windows-1/${shas[0]}-${shas[5]}`
    const second = `dev-bisect/test-windows-1/${shas[2]}-${shas[5]}`
    const fake: Fake = {
      runs: [
        run(6, first, shas[2] ?? "", "success", 11),
        { ...run(7, second, shas[3] ?? "", "", 11), status: "in_progress" },
      ],
      jobs: {},
      refs: [],
      issueText: "",
      calls: [],
    }
    createBisect({ repo: "o/p", gh: fakeGh(fake), git, now })
    expect(fake.calls.some((args) => args.includes("--method"))).toBe(false)
  })
})
