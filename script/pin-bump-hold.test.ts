/// <reference types="bun-types" />

import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { evaluate } from "../test-support/github-expression"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"

type Job = { readonly if?: string; readonly steps: readonly { readonly run?: string }[] }
const { env: workflowEnv, jobs } = Bun.YAML.parse(
  readFileSync(new URL("../.github/workflows/pin-bump-goldens.yml", import.meta.url), "utf8"),
) as { readonly env: Readonly<Record<string, string>>; readonly jobs: Readonly<Record<"hold" | "release", Job>> }

/** Whether the release job of a run starts. */
const releases = (changed: string, stale: string, push: string) =>
  Boolean(
    evaluate(jobs.release.if, {
      github: {},
      needs: { hold: { outputs: { changed } }, record: { outputs: { stale } }, push: { result: push } },
    }),
  )

// Like GitHub, it writes an event only when something changes.
const FAKE_GH = `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs"
const file = process.env.FAKE_PR
const pr = JSON.parse(readFileSync(file, "utf8"))
const args = process.argv.slice(2)
const call = args.join(" ")
if (pr.unreachable !== undefined && call.includes(pr.unreachable)) { console.error("HTTP 502"); process.exit(1) }
const value = (flag) => args[args.indexOf(flag) + 1]
const event = (name, label) => {
  pr.clock += 1
  const created_at = new Date(pr.clock * 1000).toISOString().replace(".000", "")
  pr.events.push({ event: name, created_at, actor: { login: process.env.FAKE_ACTOR }, ...(label ? { label: { name: label } } : {}) })
}
if (call.startsWith("pr view ")) console.log(JSON.stringify({ isDraft: pr.draft, labels: pr.labels.map((name) => ({ name })) }))
else if (call.startsWith("pr ready ")) {
  const draft = args.includes("--undo")
  if (pr.draft !== draft) event(draft ? "convert_to_draft" : "ready_for_review")
  pr.draft = draft
} else if (call.includes("--add-label")) {
  const label = value("--add-label")
  if (!pr.labels.includes(label)) { pr.labels.push(label); event("labeled", label) }
} else if (call.includes("--remove-label")) {
  const label = value("--remove-label")
  if (pr.labels.includes(label)) { pr.labels = pr.labels.filter((name) => name !== label); event("unlabeled", label) }
} else if (/^api .*issues\\/7\\/events/.test(call)) {
  console.log(JSON.stringify(pr.events.filter((entry) => entry.event !== pr.missing)))
  if (pr.holdDuringRelease) pr.labels.push("hold")
}
else if (!call.startsWith("label create ")) { console.error("unexpected gh " + call); process.exit(1) }
writeFileSync(file, JSON.stringify(pr))
`

type State = {
  draft: boolean
  labels: string[]
  events: unknown[]
  clock: number
  /** gh commands that contain this text fail. */
  unreachable?: string
  missing?: string
  holdDuringRelease?: boolean
}
type Action = "hold" | "draft" | "ready"

describe.skipIf(POSIX_WORKFLOW_ONLY)("pin-bump draft and hold, against a fake gh (#17879)", () => {
  let dir = ""
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "pin-bump-hold-"))
    writeFileSync(join(dir, "gh"), FAKE_GH)
    chmodSync(join(dir, "gh"), 0o755)
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  function pullRequest() {
    const file = join(mkdtempSync(join(dir, "pr-")), "pr.json")
    const write = (state: State) => writeFileSync(file, JSON.stringify(state))
    const read = () => JSON.parse(readFileSync(file, "utf8")) as State
    write({ draft: false, labels: [], events: [], clock: 0 })
    const run = async (script: string, actor: string) => {
      const env = {
        ...process.env,
        ...workflowEnv,
        PATH: `${dir}:${process.env["PATH"] ?? ""}`,
        FAKE_PR: file,
        FAKE_ACTOR: actor,
        GH_REPO: "acme/widgets",
        PR_NUMBER: "7",
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
      }
      const proc = Bun.spawn(["bash", "-c", script], { env, stdout: "ignore", stderr: "pipe" })
      const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
      if (code !== 0) throw new Error(`exit ${code}: ${stderr}`)
    }
    return {
      workflow: async (job: "hold" | "release") => {
        for (const step of jobs[job].steps) if (step.run?.includes("gh pr ")) await run(step.run, "bot")
      },
      person: (action: Action, actor = "person") =>
        run(
          action === "hold" ? "gh pr edit 7 --add-label hold" : `gh pr ready 7 ${action === "draft" ? "--undo" : ""}`,
          actor,
        ),
      set: (change: Partial<State>) => write({ ...read(), ...change }),
      later: (seconds: number) => write({ ...read(), clock: read().clock + seconds }),
      state: () => {
        const { draft, labels } = read()
        return { draft, labels }
      },
    }
  }

  test("#given an untouched pull request #when goldens are recorded #then it is a draft meanwhile and as before afterwards", async () => {
    const pr = pullRequest()
    await pr.workflow("hold")
    expect(pr.state().draft).toBe(true)
    expect(pr.state().labels).not.toContain("hold")
    await pr.workflow("release")
    expect(pr.state()).toEqual({ draft: false, labels: [] })
  })

  test("#given GitHub does not answer #when the goldens are to be recorded #then the job fails instead of going on unprotected", async () => {
    const pr = pullRequest()
    pr.set({ unreachable: "pr view" })
    await expect(pr.workflow("hold")).rejects.toThrow("HTTP 502")
  })

  test("#given GitHub does not list when the label was added #when the goldens are recorded #then the draft is not taken for the workflow's own", async () => {
    const pr = pullRequest()
    await pr.workflow("hold")
    pr.set({ missing: "labeled" })
    await pr.workflow("release")
    expect(pr.state()).toEqual({ draft: true, labels: [] })
  })

  for (const [name, actor, seconds] of [
    ["another person makes it a draft at once", "person", 0],
    ["somebody with the same account makes it a draft later", "bot", 3600],
  ] as const)
    test(`#given a run ended between its label and its draft #when ${name} #then the next run leaves that draft alone`, async () => {
      const pr = pullRequest()
      pr.set({ unreachable: "pr ready" })
      await expect(pr.workflow("hold")).rejects.toThrow("HTTP 502")
      pr.set({ unreachable: undefined })
      pr.later(seconds)
      await pr.person("draft", actor)
      await pr.workflow("hold")
      await pr.workflow("release")
      expect(pr.state()).toEqual({ draft: true, labels: [] })
    })

  test("#given hold is set while the release job reads the events #when it decides #then the draft stays", async () => {
    const pr = pullRequest()
    await pr.workflow("hold")
    pr.set({ holdDuringRelease: true })
    await pr.workflow("release")
    expect(pr.state()).toEqual({ draft: true, labels: ["hold"] })
  })

  // A held pull request stays a draft too: a label alone does not keep auto-merge from merging it.
  const cases: readonly (readonly [
    string,
    readonly Action[],
    readonly Action[],
    { draft: boolean; labels: string[] },
  ])[] = [
    ["hold from before", ["hold"], [], { draft: true, labels: ["hold"] }],
    ["hold set meanwhile", [], ["hold"], { draft: true, labels: ["hold"] }],
    ["a draft from before", ["draft"], [], { draft: true, labels: [] }],
    ["a draft made again meanwhile", [], ["ready", "draft"], { draft: true, labels: [] }],
    ["a draft and hold from before", ["draft", "hold"], [], { draft: true, labels: ["hold"] }],
    ["marked ready meanwhile", [], ["ready"], { draft: false, labels: [] }],
  ]
  for (const [name, before, meanwhile, after] of cases)
    test(`#given ${name}, by a person #when the goldens are recorded #then their choice stays`, async () => {
      const pr = pullRequest()
      for (const action of before) await pr.person(action)
      await pr.workflow("hold")
      for (const action of meanwhile) await pr.person(action)
      await pr.workflow("release")
      expect(pr.state()).toEqual(after)
    })

  test("#given an earlier run was cancelled or failed #when the next one succeeds #then the workflow's own marks are gone", async () => {
    const pr = pullRequest()
    await pr.workflow("hold")
    await pr.workflow("hold")
    await pr.workflow("release")
    expect(pr.state()).toEqual({ draft: false, labels: [] })
  })

  test("#given a run pushes new goldens #when the next run finds them fresh #then only that one takes the draft off", async () => {
    const pr = pullRequest()
    for (const [stale, draft] of [
      ["true", true],
      ["false", false],
    ] as const) {
      await pr.workflow("hold")
      if (releases("true", stale, "success")) await pr.workflow("release")
      expect(pr.state().draft).toBe(draft)
    }
    expect(pr.state().labels).toEqual([])
  })

  test("#given a person marked it ready after a failed run #when the next one succeeds #then it is ready again", async () => {
    const pr = pullRequest()
    await pr.workflow("hold")
    await pr.person("ready")
    await pr.workflow("hold")
    expect(pr.state().draft).toBe(true)
    await pr.workflow("release")
    expect(pr.state()).toEqual({ draft: false, labels: [] })
  })

  test("#given a person made it a draft again after a failed run #when the next one succeeds #then it stays a draft", async () => {
    const pr = pullRequest()
    await pr.workflow("hold")
    await pr.person("ready")
    await pr.person("draft")
    await pr.workflow("hold")
    await pr.workflow("release")
    expect(pr.state()).toEqual({ draft: true, labels: [] })
  })
})

test.each([
  ["the goldens were fresh", "true", "false", "success", true],
  ["the run has just pushed new goldens", "true", "true", "success", false],
  ["recording failed", "true", "", "skipped", false],
  ["the pull request no longer changes the pin", "false", "", "skipped", true],
  ["the pin could not be read", "", "", "skipped", false],
] as const)("#given %s #then the release job decides whether it runs", (_name, changed, stale, push, runs) => {
  expect(releases(changed, stale, push)).toBe(runs)
})
