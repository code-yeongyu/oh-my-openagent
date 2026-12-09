import { expect, test } from "bun:test"
import { mkdtemp, rm, readFile } from "node:fs/promises"
import { readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const workflowJob = (name, job) =>
  Bun.YAML.parse(readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8")).jobs[job]
const automation = workflowJob("pr-automation", "automation")
const commentRecheck = workflowJob("cla", "cla")
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const REPORT = "Report CLA result on the current PR head"

function fakeGitHub({ author, signed, existing, advanced, pr, run }) {
  const comments = []
  const checks = []
  let authorsRead = false
  const github = {
    rest: {
      actions: { getWorkflowRun: async () => ({ data: run }) },
      repos: {
        getContent: async () => ({
          data: {
            type: "file",
            encoding: "base64",
            content: Buffer.from(
              JSON.stringify({ signedContributors: signed ? [{ id: author.id, name: author.login }] : [] }),
            ).toString("base64"),
          },
        }),
      },
      pulls: {
        get: async () => ({ data: advanced && authorsRead ? { ...pr, head: { ...pr.head, sha: "new-head" } } : pr }),
        listCommits() {},
        list() {},
      },
      issues: {
        listComments() {},
        createComment: async (args) => comments.push({ operation: "create", ...args }),
        updateComment: async (args) => comments.push({ operation: "update", ...args }),
      },
      checks: { create: async (args) => checks.push(args) },
    },
    paginate: async (method, args) => {
      if (method === github.rest.pulls.list) {
        expect(args).toMatchObject({ state: "open", head: `${author.login}:contribution` })
        return [pr]
      }
      if (method === github.rest.pulls.listCommits) {
        authorsRead = true
        return [{ author: author.id ? author : null, commit: { author: { email: author.email } } }]
      }
      if (method === github.rest.issues.listComments)
        return existing
          ? [
              {
                id: 99,
                user: { login: "github-actions[bot]" },
                body: "All contributors have signed the CLA.<sub>Posted by the **CLA Assistant Lite bot**.</sub>",
              },
            ]
          : []
      throw new Error("Unexpected paginated API")
    },
  }
  return { github, comments, checks }
}

// Replays the real workflow scripts: the workflow_run consumer (pr-automation.yml) or the
// signing/recheck comment path (cla.yml). `result` stands in for a signature step that did not complete.
async function replay({
  workflow = "pr-automation",
  signed = false,
  allowlisted = false,
  login,
  id = 567,
  email,
  existing = false,
  advanced = false,
  result,
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), "cla-replay-"))
  const oldEnv = { ...process.env }
  const outputs = new Map()
  // Outputs per step id, so each step's declared `env` resolves exactly as Actions would.
  const stepOutputs = new Map()
  let running
  // `email` alone replays a commit whose author email links to no GitHub account.
  const author = email
    ? { login: "unsigned-fork-contributor", email }
    : allowlisted
      ? { login: "code-yeongyu", id: 11153873 }
      : { login: login ?? "unsigned-fork-contributor", id }
  const pr = {
    number: 42,
    state: "open",
    head: { sha: "fork-head", repo: { id: 2 } },
    base: { repo: { id: 1, full_name: "owner/project" } },
  }
  const run = {
    path: ".github/workflows/pr-automation-signal.yml",
    event: "pull_request",
    status: "completed",
    conclusion: "success",
    repository: pr.base.repo,
    head_repository: { id: 2, owner: { login: author.login } },
    head_branch: "contribution",
    head_sha: pr.head.sha,
    pull_requests: [],
  }
  const { github, comments, checks } = fakeGitHub({ author, signed, existing, advanced, pr, run })
  const viaComment = workflow === "cla"
  const context = viaComment
    ? { repo: { owner: "owner", repo: "project" }, eventName: "issue_comment", payload: { issue: { number: 42 } } }
    : { repo: { owner: "owner", repo: "project" }, eventName: "workflow_run", payload: { workflow_run: { id: 123 } } }
  const core = {
    info() {},
    setFailed: (message) => {
      throw new Error(message)
    },
    setOutput: (key, value) => {
      outputs.set(key, String(value))
      if (running) stepOutputs.set(`${running}.${key}`, String(value))
    },
  }
  const job = viaComment ? commentRecheck : automation
  try {
    process.env.GITHUB_WORKSPACE = fileURLToPath(new URL("..", import.meta.url))
    process.env.RUNNER_TEMP = dir
    process.env.GITHUB_EVENT_NAME = context.eventName
    process.env.GITHUB_EVENT_PATH = join(dir, "actual-event.json")
    // A step runs with the env its YAML declares, resolved from the earlier steps' outputs and outcome.
    const resolve = (value) =>
      String(value).replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, expression) => {
        const output = /^steps\.([\w-]+)\.outputs\.([\w-]+)$/.exec(expression)
        if (output) return stepOutputs.get(`${output[1]}.${output[2]}`) ?? ""
        if (/^steps\.[\w-]+\.outcome$/.test(expression)) return result ?? "success"
        if (expression === "github.event.issue.number") return "42"
        throw new Error(`unresolved workflow expression: ${expression}`)
      })
    const execute = async (step) => {
      for (const [key, value] of Object.entries(step.env ?? {})) process.env[key] = resolve(value)
      running = step.id
      try {
        await new AsyncFunction("github", "context", "core", step.with.script)(github, context, core)
      } finally {
        running = undefined
      }
    }
    if (!viaComment) {
      await execute(automation.steps.find((step) => step.id === "pr"))
      expect(JSON.parse(await readFile(join(dir, "cla-pr-event.json"), "utf8")).number).toBe(42)
      process.env.PR_NUMBER = outputs.get("pr_number")
    }
    const check = job.steps.find((step) => step.id === "cla_state")
    if (check) await execute(check)
    await execute(job.steps.find((step) => step.name === REPORT))
    return { comments, checks, outputs }
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in oldEnv)) delete process.env[key]
    Object.assign(process.env, oldEnv)
    await rm(dir, { recursive: true, force: true })
  }
}

test("an unsigned fork workflow_run delivers signing instructions and fails the exact-head CLA check", async () => {
  const result = await replay()
  expect(result.comments).toHaveLength(1)
  expect(result.comments[0]).toMatchObject({ operation: "create", owner: "owner", repo: "project", issue_number: 42 })
  expect(result.comments[0].body).toContain("I have read the CLA Document and I hereby sign the CLA")
  expect(result.comments[0].body).toContain("unsigned-fork-contributor")
  // The pinned action consumes this sentinel when adopting the instruction comment.
  expect(result.comments[0].body).toMatch(/CLA Assistant Lite bot/)
  expect(result.checks).toHaveLength(1)
  expect(result.checks[0]).toMatchObject({ name: "cla", head_sha: "fork-head", conclusion: "failure" })
  expect(result.checks[0].output.summary).toContain("@unsigned-fork-contributor")
  expect(result.checks[0].output.summary).not.toMatch(/success/i)
})

// Both entry points must agree on who is exempt: a login allowlisted in only one of them
// passed a recheck comment but failed every push (#16404: pukuba). Exemption is by account id.
test.each(["pr-automation", "cla"])("%s: signed, allowlisted and our automation authors pass", async (workflow) => {
  for (const options of [
    { signed: true },
    { allowlisted: true },
    { login: "pukuba", id: 50164908 },
    { login: "sisyphus-kanye-po[bot]", id: 364048213 },
  ]) {
    const result = await replay({ workflow, ...options })
    expect(result.comments).toHaveLength(0)
    expect(result.checks[0].conclusion).toBe("success")
  }
})

// omo-bot (196265294) is an account we do not own; `botanist` once matched the `bot*` prefix (#16404).
test.each(["pr-automation", "cla"])("%s: accounts we do not own must sign", async (workflow) => {
  for (const [login, id] of [
    ["omo-bot", 196265294],
    ["botanist", 901],
    ["code-yeongyu", 905],
  ]) {
    const result = await replay({ workflow, login, id })
    expect(result.checks[0].conclusion).toBe("failure")
    expect(result.checks[0].output.summary).toContain(`@${login}`)
  }
})

test.each(["pr-automation", "cla"])(
  "%s: a commit with no linked account fails under its author email",
  async (workflow) => {
    const result = await replay({ workflow, email: "lane@localhost" })
    expect(result.outputs.get("needs_cla_action")).toBe("true")
    expect(result.checks[0].conclusion).toBe("failure")
    expect(result.checks[0].output.summary).toContain("lane@localhost")
  },
)

test("a recheck comment for an unsigned author reports failure naming that author", async () => {
  const result = await replay({ workflow: "cla" })
  expect(result.outputs.get("needs_cla_action")).toBe("true")
  expect(result.checks[0]).toMatchObject({ name: "cla", head_sha: "fork-head", conclusion: "failure" })
  expect(result.checks[0].output.summary).toContain("@unsigned-fork-contributor")
  expect(result.checks[0].output.summary).not.toMatch(/success/i)
})

test.each(["pr-automation", "cla"])(
  "%s: a signature check that did not complete fails with its outcome, never a success summary",
  async (workflow) => {
    const result = await replay({ workflow, signed: true, result: "failure" })
    expect(result.checks[0].conclusion).toBe("failure")
    expect(result.checks[0].output.summary).toContain("failure")
    expect(result.checks[0].output.summary).not.toMatch(/success/i)
  },
)

test("rechecks update the bot request rather than posting duplicate instructions", async () => {
  const result = await replay({ existing: true })
  expect(result.comments).toHaveLength(1)
  expect(result.comments[0]).toMatchObject({ operation: "update", comment_id: 99 })
  expect(result.checks[0].conclusion).toBe("failure")
})

test("a superseded head receives neither signing instructions nor a successful check", async () => {
  const result = await replay({ advanced: true })
  expect(result.comments).toHaveLength(0)
  expect(result.checks).toHaveLength(0)
})

// A push between reading the commit authors and publishing must not inherit that verdict: the reporter publishes only
// on the head captured before the authors were read (#16404 review). The fake advances the head once the commit list
// has been read, so a head fetched after that is the new, uninspected one.
test.each(["pr-automation", "cla"])(
  "%s: a head that advances after the authors are read receives no successful check",
  async (workflow) => {
    const result = await replay({ workflow, signed: true, advanced: true })
    expect(result.checks).toEqual([])
  },
)
