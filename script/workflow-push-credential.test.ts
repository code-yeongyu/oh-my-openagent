/// <reference types="bun-types" />

// A push made with the workflow's own GITHUB_TOKEN starts no workflow (GitHub docs, "Triggering a workflow from a
// workflow"), so a branch a job pushes to sits without CI until someone pushes again by hand. pin-bump-goldens.yml did
// that to #16958 twice (#16952). Every job that runs `git push` therefore authenticates with a credential that starts
// workflows: a GitHub App installation token or a repository secret other than GITHUB_TOKEN. A job whose push needs no
// workflow to react is listed in GITHUB_TOKEN_PUSHES with the reason.

import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"

const workflowsDir = new URL("../.github/workflows/", import.meta.url)
const GIT_PUSH = /(?:^|[\s;&|(])git(?:\s+-c\s+\S+)*\s+push\b/m
const CREDENTIAL = /\$\{\{\s*(secrets\.[A-Za-z0-9_]+|github\.token|steps\.[\w-]+\.outputs\.token)\s*\}\}/g
const APP_TOKEN_ACTION = /^actions\/create-github-app-token@[0-9a-f]{40}$/
const APP_ID = "${{ secrets.OMO_BUNDLE_BOT_APP_ID }}"
const APP_KEY = "${{ secrets.OMO_BUNDLE_BOT_PRIVATE_KEY }}"

type Step = {
  readonly id?: string
  readonly uses?: string
  readonly run?: string
  readonly with?: Record<string, unknown>
  readonly env?: Record<string, unknown>
}
type Job = {
  readonly env?: Record<string, unknown>
  readonly permissions?: Record<string, unknown>
  readonly steps?: readonly Step[]
}

const TAG_DISPATCH =
  "pushes a release tag only; the publish run it needs is started explicitly with `gh workflow run`, which GITHUB_TOKEN may do"

/** `<file>/<job>` -> why a GITHUB_TOKEN push is enough there. */
const GITHUB_TOKEN_PUSHES: Readonly<Record<string, string>> = {
  "publish.yml/dispatch-provenance-safe-publish": TAG_DISPATCH,
  "publish.yml/tag-prepared-source": TAG_DISPATCH,
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function jobsOf(file: string): Record<string, Job> {
  const parsed: unknown = Bun.YAML.parse(readFileSync(new URL(file, workflowsDir), "utf8"))
  const jobs = isRecord(parsed) ? parsed["jobs"] : undefined
  return isRecord(jobs) ? (jobs as Record<string, Job>) : {}
}

function pushingJobs(): Map<string, Job> {
  const out = new Map<string, Job>()
  for (const file of readdirSync(workflowsDir).filter((name) => /\.ya?ml$/.test(name)))
    for (const [name, job] of Object.entries(jobsOf(file)))
      if ((job.steps ?? []).some((step) => GIT_PUSH.test(String(step.run ?? "")))) out.set(`${file}/${name}`, job)
  return out
}

const isCheckout = (step: Step) => (step.uses ?? "").startsWith("actions/checkout@")

/**
 * The credentials Git itself sends on push. A checkout that persists credentials installs an `http.extraheader`
 * that wins over anything else, so its token is the push credential. Without one, Git only sees a credential written
 * into the push command (a token in the remote URL), inline or through an env var that command expands. Env vars the
 * command never expands (`GH_TOKEN` for the gh CLI, say) are not Git credentials.
 */
function pushCredentials(job: Job): string[] {
  const steps = job.steps ?? []
  const persisted = steps
    .filter((step) => isCheckout(step) && step.with?.["persist-credentials"] !== false)
    .map((step) => (typeof step.with?.["token"] === "string" ? step.with["token"] : "${{ github.token }}"))
  const supplied =
    persisted.length > 0
      ? persisted
      : steps
          .filter((step) => GIT_PUSH.test(String(step.run ?? "")))
          .flatMap((step) => {
            const run = String(step.run)
            const expanded = Object.entries({ ...job.env, ...step.env })
              .filter(([name]) => new RegExp(`\\$\\{?${name}\\b`).test(run))
              .map(([, value]) => String(value))
            return [run, ...expanded]
          })
  return supplied.flatMap((text) => [...text.matchAll(CREDENTIAL)].map((match) => match[1] ?? ""))
}

function appTokenStepIds(job: Job): Set<string> {
  const ids = (job.steps ?? []).filter((step) => APP_TOKEN_ACTION.test(step.uses ?? "")).map((step) => step.id ?? "")
  return new Set(ids.filter(Boolean))
}

function startsWorkflows(job: Job): boolean {
  const apps = appTokenStepIds(job)
  return pushCredentials(job).some((credential) => {
    const step = /^steps\.([\w-]+)\.outputs\.token$/.exec(credential)
    if (step) return apps.has(step[1] ?? "")
    return credential !== "github.token" && credential !== "secrets.GITHUB_TOKEN"
  })
}

describe("credentials of workflow pushes (#16952)", () => {
  const jobs = pushingJobs()

  test("#given every job that runs git push #when its push credential is read #then it starts workflows or is listed", () => {
    const offenders = [...jobs].filter(([id, job]) => !startsWorkflows(job) && GITHUB_TOKEN_PUSHES[id] === undefined)
    const stale = Object.keys(GITHUB_TOKEN_PUSHES).filter((id) => {
      const job = jobs.get(id)
      return job === undefined || startsWorkflows(job)
    })
    expect({ offenders: offenders.map(([id]) => id), stale }).toEqual({ offenders: [], stale: [] })
  })

  test("#given pin-bump-goldens #when it pushes the goldens #then its checkout token is the bundle bot App token", () => {
    const pushes = [...jobs].filter(([id]) => id === "pin-bump-goldens.yml/push")
    expect(pushes.length).toBeGreaterThan(0)
    for (const [id, job] of pushes) {
      const steps = job.steps ?? []
      const app = steps.findIndex((step) => APP_TOKEN_ACTION.test(step.uses ?? ""))
      const checkouts = steps.map((step, index) => ({ step, index })).filter(({ step }) => isCheckout(step))
      expect({ id, app: app >= 0 ? steps[app]?.with : undefined }).toEqual({
        id,
        app: expect.objectContaining({ "client-id": APP_ID, "private-key": APP_KEY }),
      })
      const appId = steps[app]?.id ?? ""
      expect(checkouts.map(({ step, index }) => ({ token: step.with?.["token"], afterApp: index > app }))).toEqual(
        checkouts.map(() => ({ token: `\${{ steps.${appId}.outputs.token }}`, afterApp: true })),
      )
    }
  })

  test("#given pin-bump-goldens #when it edits the hold label #then hold and release use the PR PAT and only push uses the App token", () => {
    const workflow = jobsOf("pin-bump-goldens.yml")
    const hold = workflow.hold
    const record = workflow.record
    const push = workflow.push
    const release = workflow.release
    const labelEdits = [hold, record, push, release]
      .flatMap((job) => job?.steps ?? [])
      .filter((step) => /gh pr edit .*--(?:add|remove)-label\s+hold/.test(String(step.run ?? "")))
    expect(labelEdits).toHaveLength(2)
    expect(labelEdits.map((step) => step.env?.GH_TOKEN)).toEqual(["\${{ secrets.GH_PAT }}", "\${{ secrets.GH_PAT }}"])
    expect((record?.steps ?? []).some((step) => APP_TOKEN_ACTION.test(step.uses ?? ""))).toBe(false)
    expect((hold?.steps ?? []).some((step) => APP_TOKEN_ACTION.test(step.uses ?? ""))).toBe(false)
    expect((release?.steps ?? []).some((step) => APP_TOKEN_ACTION.test(step.uses ?? ""))).toBe(false)
    const pushAppToken = (push?.steps ?? []).filter((step) => APP_TOKEN_ACTION.test(step.uses ?? ""))
    expect(pushAppToken).toHaveLength(1)
    expect(pushAppToken[0]?.with).toEqual(
      expect.objectContaining({ "client-id": APP_ID, "private-key": APP_KEY, "permission-contents": "write" }),
    )
    expect(pushAppToken[0]?.with?.["permission-pull-requests"]).toBeUndefined()
  })

  test("#given synthetic jobs #when classified #then only GITHUB_TOKEN-only pushes fail to start workflows", () => {
    const push: Step = { run: 'git -c user.name=x commit -m m\ngit push origin "HEAD:${HEAD_REF}"' }
    const checkout = (token?: string): Step => ({ uses: "actions/checkout@v7", ...(token ? { with: { token } } : {}) })
    const app: Step = { id: "app", uses: `actions/create-github-app-token@${"a".repeat(40)}` }
    const cases: Array<[string, Job, boolean]> = [
      ["default checkout", { steps: [checkout(), push] }, false],
      ["github.token", { steps: [checkout("${{ github.token }}"), push] }, false],
      [
        "GITHUB_TOKEN env",
        { steps: [checkout(), { ...push, env: { GH_TOKEN: "${{ secrets.GITHUB_TOKEN }}" } }] },
        false,
      ],
      [
        "unpinned app action",
        {
          steps: [
            { ...app, uses: "actions/create-github-app-token@v3" },
            checkout("${{ steps.app.outputs.token }}"),
            push,
          ],
        },
        false,
      ],
      ["app token", { steps: [app, checkout("${{ steps.app.outputs.token }}"), push] }, true],
      ["unused PAT env", { steps: [checkout(), { ...push, env: { GH_TOKEN: "${{ secrets.GH_PAT }}" } }] }, false],
      [
        "default checkout plus an unrelated secret",
        { env: { NPM_TOKEN: "${{ secrets.NPM_TOKEN }}" }, steps: [checkout(), push] },
        false,
      ],
      [
        "PAT in the push URL",
        {
          steps: [
            { ...checkout(), with: { "persist-credentials": false } },
            {
              run: 'git push "https://x-access-token:${PAT}@github.com/o/r.git" HEAD:main',
              env: { PAT: "${{ secrets.GH_PAT }}" },
            },
          ],
        },
        true,
      ],
    ]
    expect(cases.map(([name, job]) => [name, startsWorkflows(job)])).toEqual(
      cases.map(([name, , want]) => [name, want]),
    )
  })
})
