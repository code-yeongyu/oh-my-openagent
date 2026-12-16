/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import { removeTreeSync } from "../test-support/remove-tree"
import { hermeticBashEnv, POSIX_WORKFLOW_ONLY, runWorkflowBash } from "./fixtures/workflow-shell"

/**
 * #16562: every dev commit whose CI is green is published to the npm beta tag as the next unused X.Y.Z, and stable is a
 * promotion of that same build: one dispatch moves latest and reads it back. These cases run the workflow's own steps.
 */

const workflowText = readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8").replace(
  /\r\n/g,
  "\n",
)
const Step = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  if: z.string().optional(),
  run: z.string().optional(),
  env: z.record(z.string(), z.unknown()).optional(),
})
const Job = z.object({
  needs: z.union([z.string(), z.array(z.string())]).optional(),
  if: z.string().optional(),
  uses: z.string().optional(),
  with: z.record(z.string(), z.unknown()).optional(),
  steps: z.array(Step).default([]),
})
const workflow = z
  .object({
    on: z.object({
      workflow_dispatch: z.object({ inputs: z.record(z.string(), z.object({ type: z.string() }).passthrough()) }),
      workflow_run: z.object({
        workflows: z.array(z.string()),
        types: z.array(z.string()),
        branches: z.array(z.string()),
      }),
    }),
    jobs: z.record(z.string(), Job),
  })
  .parse(Bun.YAML.parse(workflowText))

function job(name: string): z.infer<typeof Job> {
  const found = workflow.jobs[name]
  if (!found) throw new Error(`publish.yml has no job ${name}`)
  return found
}

function step(jobName: string, id: string): z.infer<typeof Step> & { run: string } {
  const found = job(jobName).steps.find((candidate) => candidate.id === id)
  if (!found?.run) throw new Error(`publish.yml ${jobName} has no step id=${id}`)
  return { ...found, run: found.run }
}

function needsOf(name: string): readonly string[] {
  const needs = job(name).needs
  return needs === undefined ? [] : typeof needs === "string" ? [needs] : needs
}

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) removeTreeSync(root, { maxRetries: 10, retryDelay: 200 })
})

const REPO_ROOT = new URL("..", import.meta.url).pathname

function runStep(body: string, env: Record<string, string>, stubs = "", cwd?: string) {
  const root = mkdtempSync(join(tmpdir(), "publish-beta-"))
  roots.push(root)
  const output = join(root, "output")
  const calls = join(root, "calls")
  writeFileSync(output, "")
  writeFileSync(calls, "")
  const script = join(root, "step.sh")
  writeFileSync(script, `${stubs}\n${body}`)
  const result = runWorkflowBash(root, script, {
    cwd: cwd ?? root,
    encoding: "utf8",
    timeout: 20_000,
    env: hermeticBashEnv(join(root, "tmp"), {
      ...env,
      GITHUB_OUTPUT: output,
      CALLS: calls,
      GITHUB_STEP_SUMMARY: "/dev/null",
    }),
  })
  const outputs: Record<string, string> = {}
  for (const line of readFileSync(output, "utf8").split("\n")) {
    const i = line.indexOf("=")
    if (i > 0) outputs[line.slice(0, i)] = line.slice(i + 1)
  }
  return {
    status: result.status ?? -1,
    text: `${result.stdout}${result.stderr}`,
    outputs,
    calls: readFileSync(calls, "utf8"),
  }
}

const NPM_STUB = `npm() {
  case "$*" in
    "view oh-my-opencode versions --json") printf '%s\\n' '["5.1.100","5.1.101","5.1.106","5.1.107","5.2.0-beta.3"]' ;;
    *) return 0 ;;
  esac
}
curl() { printf '404'; }
git() { case "$*" in "ls-remote"*) printf '%s\n' "\${RESERVED_REFS:-}" ;; *) command git "$@" ;; esac; }
node() { command node "$@"; }`

describe("publish.yml beta channel (#16562)", () => {
  test("#then a successful ci push run on dev triggers publish.yml", () => {
    expect(workflow.on.workflow_run).toEqual({ workflows: ["ci"], types: ["completed"], branches: ["dev"] })
    expect(workflow.on.workflow_dispatch.inputs.channel?.type).toBe("choice")
  })

  test("#then the trigger event starts only the beta dispatcher; every other root job is a dispatch", () => {
    for (const [name, definition] of Object.entries(workflow.jobs)) {
      if (needsOf(name).length > 0 || name === "beta-from-green-dev") continue
      expect(definition.if ?? "", name).toContain("github.event_name == 'workflow_dispatch'")
    }
    expect(job("gate-reuse").if ?? "").toContain("github.event_name == 'workflow_dispatch'")
    expect(job("beta-from-green-dev").if ?? "").toContain("github.event.workflow_run.conclusion == 'success'")
    expect(job("beta-from-green-dev").if ?? "").toContain("github.event.workflow_run.event == 'push'")
  })

  test("#then a beta dispatches its own full CI run at the pin: a superseded dev push run cannot prove it (#16412)", () => {
    expect(job("pin-ci").if ?? "").not.toContain("inputs.channel")
  })

  test("#then a beta never takes the Latest badge or moves master; promotion does", () => {
    const release = job("release").steps
    const mirror = release.find((candidate) => candidate.name === "Mirror release to master")
    expect(mirror?.if ?? "").toContain("inputs.channel != 'beta'")
    expect(step("release", "github-release").run).toContain("--latest=false")
  })

  test("#then promotion moves latest through the read-back move script and moves nothing else first", () => {
    const move = step("promote", "move")
    expect(move.run).toContain(".github/scripts/npm-dist-tag-move.sh")
    expect(move.env).toMatchObject({ DIST_TAG: "latest" })
    expect(job("promote").if ?? "").toContain("inputs.promote_version != ''")
    expect(needsOf("promote-installer")).toContain("promote")
    expect(needsOf("promote-finish")).toEqual(expect.arrayContaining(["promote", "promote-installer"]))
  })
})

describe.skipIf(POSIX_WORKFLOW_ONLY)("publish.yml beta version and dispatch (#16562)", () => {
  test("#given a green ci push run #when the trigger fires #then it dispatches a pinned beta of that exact commit", () => {
    const sha = "a".repeat(40)
    const result = runStep(
      step("beta-from-green-dev", "dispatch").run,
      { HEAD_SHA: sha },
      `gh() { printf '%s\\n' "$*" >> "$CALLS"; }`,
    )

    expect(result.status, result.text).toBe(0)
    expect(result.calls).toContain("workflow run publish.yml --ref dev")
    expect(result.calls).toContain(`source_sha=${sha}`)
    expect(result.calls).toContain("channel=beta")
  })

  for (const channel of ["beta", "stable"] as const) {
    test(`#given betas already used 5.1.107 #when a ${channel} release computes its version #then it takes 5.1.108 on ${channel === "beta" ? "beta" : "latest"}`, () => {
      const version = runStep(
        step("release-metadata", "version").run,
        { BUMP: "patch", CHANNEL: channel, RAW_VERSION: "" },
        NPM_STUB,
        REPO_ROOT,
      )
      expect(version.status, version.text).toBe(0)
      expect(version.outputs.version).toBe("5.1.108")
      expect(version.outputs.dist_tag).toBe(channel === "beta" ? "beta" : "")

      const omoAi = runStep(step("release-metadata", "omo-ai").run, { VERSION: "5.1.108", CHANNEL: channel }, NPM_STUB)
      expect(omoAi.status, omoAi.text).toBe(0)
      expect(omoAi.outputs.omo_ai_version).toBe("5.1.108")
      expect(omoAi.outputs.omo_ai_dist_tag).toBe(channel === "beta" ? "beta" : "latest")
    })
  }

  test("#given a red beta and an open alert #when the next red beta reports #then it opens no second alert", () => {
    const alert = step("beta-alert", "alert").run
    const stubs = `gh() { printf '%s\\n' "$*" >> "$CALLS"; case "$*" in "issue list"*) printf '42\\n' ;; esac; }`
    const again = runStep(
      alert,
      {
        RELEASE_RESULT: "failure",
        WRAPPER_RESULT: "skipped",
        VERIFY_RESULT: "skipped",
        ASSETS_RESULT: "skipped",
        INSTALLER_RESULT: "skipped",
        CHANNEL_RESULT: "skipped",
        RUN_URL: "https://example.invalid/run/1",
        SHA: "b".repeat(40),
      },
      stubs,
    )
    expect(again.status, again.text).toBe(0)
    expect(again.calls).not.toContain("issue create")

    const first = runStep(
      alert,
      {
        RELEASE_RESULT: "failure",
        WRAPPER_RESULT: "skipped",
        VERIFY_RESULT: "skipped",
        ASSETS_RESULT: "skipped",
        INSTALLER_RESULT: "skipped",
        CHANNEL_RESULT: "skipped",
        RUN_URL: "https://example.invalid/run/1",
        SHA: "b".repeat(40),
      },
      `gh() { printf '%s\\n' "$*" >> "$CALLS"; }`,
    )
    expect(first.calls).toContain("issue create")

    const green = runStep(
      alert,
      {
        RELEASE_RESULT: "success",
        WRAPPER_RESULT: "success",
        VERIFY_RESULT: "success",
        ASSETS_RESULT: "success",
        INSTALLER_RESULT: "success",
        CHANNEL_RESULT: "skipped",
        RUN_URL: "https://example.invalid/run/2",
        SHA: "c".repeat(40),
      },
      stubs,
    )
    expect(green.calls).toContain("issue close 42")
  })
})

describe.skipIf(POSIX_WORKFLOW_ONLY)("publish.yml beta review 6312427157 (#16577)", () => {
  test.each([
    ["true", false],
    ["false", true],
  ] as const)("#given promote_version with dry_run=%s #then the promotion %s before any write", (dryRun, proceeds) => {
    const refuse = step("promote", "refuse-dry-run")
    const steps = job("promote").steps
    expect(steps.findIndex((candidate) => candidate.id === "refuse-dry-run")).toBeLessThan(
      steps.findIndex((candidate) => candidate.id === "move"),
    )
    const result = runStep(refuse.run, { DRY_RUN: dryRun })
    expect(result.status === 0, result.text).toBe(proceeds)
    for (const downstream of ["promote-installer", "promote-finish"]) {
      expect(needsOf(downstream)).toContain("promote")
      expect(job(downstream).if ?? "").not.toContain("always()")
    }
  })

  test("#given parent A reserved v5.1.108 but npm still reports 5.1.107 #when parent B allocates #then B takes 5.1.109", () => {
    const version = runStep(
      step("release-metadata", "version").run,
      {
        BUMP: "patch",
        CHANNEL: "beta",
        RAW_VERSION: "",
        RESERVED_REFS: "aaaa\trefs/tags/v5.1.108\nbbbb\trefs/heads/release/v5.1.108-source-state",
      },
      NPM_STUB,
      REPO_ROOT,
    )
    expect(version.status, version.text).toBe(0)
    expect(version.outputs.version).toBe("5.1.109")
  })

  test.each([
    ["has no changelog fragment (a release-state landing)", "[]", false],
    ["has a changelog fragment", '[{"name":"16700.md"}]', true],
  ] as const)(
    "#given the green dev commit %s #when the trigger fires #then a beta is dispatched: %s",
    (_name, listing, dispatched) => {
      const result = runStep(
        step("beta-from-green-dev", "dispatch").run,
        { HEAD_SHA: "d".repeat(40), GH_REPO: "code-yeongyu/oh-my-openagent" },
        `gh() { printf '%s\\n' "$*" >> "$CALLS"; case "$*" in api*contents/changes/unreleased*) printf '%s' '${listing}' | jq -r "\${@: -1}" ;; esac; }`,
      )
      expect(result.status, result.text).toBe(0)
      expect(result.calls.includes("workflow run publish.yml")).toBe(dispatched)
    },
  )

  const IN_FLIGHT_STATUSES = ["queued", "in_progress", "waiting", "pending", "requested"] as const
  function runsStub(byStatus: Partial<Record<(typeof IN_FLIGHT_STATUSES)[number], unknown[]>>): string {
    const cases = IN_FLIGHT_STATUSES.map(
      (status) =>
        `*"actions/workflows/publish.yml/runs?status=${status}&"*) printf '%s' '${JSON.stringify({ workflow_runs: byStatus[status] ?? [] })}' | jq -c "\${@: -1}" ;;`,
    ).join("\n    ")
    return `gh() { printf '%s\\n' "$*" >> "$CALLS"; case "$*" in
    ${cases}
    *) return 1 ;;
  esac; }`
  }
  const inFlightEnv = {
    GH_REPO: "code-yeongyu/oh-my-openagent",
    GITHUB_RUN_ID: "49687834700",
    HEAD_SHA: "8".repeat(40),
  }
  const v5130 = {
    id: 49687764080,
    status: "in_progress",
    conclusion: null,
    event: "workflow_dispatch",
    display_title: "release 5.1.130 beta",
    html_url: "https://github.com/code-yeongyu/oh-my-openagent/actions/runs/49687764080",
  }

  test("#then the beta dispatch runs only when no release is in flight (#16953 case 5)", () => {
    const steps = job("beta-from-green-dev").steps
    const guard = steps.findIndex((candidate) => candidate.id === "in-flight")
    expect(guard).toBeGreaterThanOrEqual(0)
    expect(guard).toBeLessThan(steps.findIndex((candidate) => candidate.id === "dispatch"))
    expect(step("beta-from-green-dev", "dispatch").if).toBe("steps.in-flight.outputs.blocked == 'false'")
  })

  test.each(IN_FLIGHT_STATUSES)(
    "#given the pinned v5.1.130 release run is %s #when the trigger fires #then the beta is skipped and that run is named",
    (status) => {
      const result = runStep(
        step("beta-from-green-dev", "in-flight").run,
        inFlightEnv,
        runsStub({ [status]: [{ ...v5130, status }] }),
        REPO_ROOT,
      )
      expect(result.status, result.text).toBe(0)
      expect(result.outputs.blocked).toBe("true")
      expect(result.text).toContain("49687764080")
      expect(result.calls).not.toContain("workflow run")
    },
  )

  test("#given only this trigger run is in flight #when the trigger fires #then the beta dispatch goes ahead", () => {
    const self = { ...v5130, id: 49687834700, event: "workflow_run", display_title: "beta trigger x" }
    const result = runStep(
      step("beta-from-green-dev", "in-flight").run,
      inFlightEnv,
      runsStub({ in_progress: [self] }),
      REPO_ROOT,
    )
    expect(result.status, result.text).toBe(0)
    expect(result.outputs.blocked).toBe("false")
  })

  test("#given the publish run list cannot be read #when the trigger fires #then the step fails and nothing is dispatched", () => {
    const result = runStep(
      step("beta-from-green-dev", "in-flight").run,
      inFlightEnv,
      `gh() { printf '%s\\n' "$*" >> "$CALLS"; echo "gh: Server Error (HTTP 502)" >&2; return 1; }`,
      REPO_ROOT,
    )
    expect(result.status).not.toBe(0)
    expect(result.outputs.blocked).toBeUndefined()
    expect(result.calls).not.toContain("workflow run")
  })

  const downstream = ["WRAPPER_RESULT", "VERIFY_RESULT", "ASSETS_RESULT", "INSTALLER_RESULT", "CHANNEL_RESULT"] as const
  const green = {
    RELEASE_RESULT: "success",
    WRAPPER_RESULT: "success",
    VERIFY_RESULT: "success",
    ASSETS_RESULT: "success",
    CHANNEL_RESULT: "skipped",
    INSTALLER_RESULT: "success",
  }
  const openAlert = `gh() { printf '%s\\n' "$*" >> "$CALLS"; case "$*" in "issue list"*) printf '42\\n' ;; esac; }`

  test("#then the beta alert waits for publication, verification and the installer", () => {
    expect(needsOf("beta-alert")).toEqual(
      expect.arrayContaining([
        "release",
        "publish-wrapper",
        "post-publish-verify",
        "installer-mirror-assets",
        "installer-mirror",
        "installer-mirror-beta",
      ]),
    )
  })

  test("#given release and every downstream job succeeded (the installer channel skipped) #then the open alert closes", () => {
    const result = runStep(step("beta-alert", "alert").run, { ...green, RUN_URL: "u", SHA: "e".repeat(40) }, openAlert)
    expect(result.status, result.text).toBe(0)
    expect(result.calls).toContain("issue close 42")
  })

  test.each(downstream)(
    "#given release succeeded but %s failed #then the alert stays open and is not closed",
    (name) => {
      const result = runStep(
        step("beta-alert", "alert").run,
        { ...green, [name]: "failure", RUN_URL: "u", SHA: "e".repeat(40) },
        openAlert,
      )
      expect(result.status, result.text).toBe(0)
      expect(result.calls).not.toContain("issue close")
    },
  )

  test("#given the npm version lookup fails and the reservation lookup succeeds #when a beta allocates #then the step stops", () => {
    const failingNpm = NPM_STUB.replace(
      '"view oh-my-opencode versions --json") printf',
      '"view oh-my-opencode versions --json") return 42; printf',
    )
    const version = runStep(
      step("release-metadata", "version").run,
      { BUMP: "patch", CHANNEL: "beta", RAW_VERSION: "", RESERVED_REFS: "aaaa\trefs/tags/v5.1.107" },
      failingNpm,
      REPO_ROOT,
    )
    expect(version.status, version.text).not.toBe(0)
    expect(version.outputs.version).toBeUndefined()
  })

  test.each([
    ["is absent (HTTP 404: the stamp removed every fragment)", "gh: Not Found (HTTP 404)", false],
    ["cannot be read for another reason (HTTP 502)", "gh: Server Error (HTTP 502)", true],
  ] as const)(
    "#given changes/unreleased at the green commit %s #when the trigger fires #then a beta is dispatched: %s",
    (_name, error, dispatched) => {
      const result = runStep(
        step("beta-from-green-dev", "dispatch").run,
        { HEAD_SHA: "d".repeat(40), GH_REPO: "code-yeongyu/oh-my-openagent" },
        `gh() { printf '%s\\n' "$*" >> "$CALLS"; case "$*" in api*contents/changes/unreleased*) echo "${error}" >&2; return 1 ;; esac; }`,
      )
      expect(result.status, result.text).toBe(0)
      expect(result.calls.includes("workflow run publish.yml")).toBe(dispatched)
    },
  )
})
