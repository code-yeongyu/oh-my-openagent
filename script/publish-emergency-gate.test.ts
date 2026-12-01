/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { planEmergencyDispatch } from "./emergency-release"

// Release security contract (#15779): the emergency inputs of publish.yml. Only an admin/maintain actor AND triggering
// actor may start one, it carries a reason and an incident, it never mixes with the pinned, receipt, LazyCodex-only or
// operator paths, it skips exactly dev's tip gates, and what it skipped runs after the release without gating it. The
// admission step runs from the parsed workflow with `gh` stubbed; the wiring is read from the parsed workflow.

type Step = { name?: string; id?: string; run?: string; if?: string }
type Job = { if?: string; needs?: string[]; steps?: Step[] }
type Workflow = { on: { workflow_dispatch: { inputs: Record<string, unknown> } }; jobs: Record<string, Job> }

const publish = Bun.YAML.parse(
  readFileSync(new URL("../.github/workflows/publish.yml", import.meta.url), "utf8").replace(/\r\n/g, "\n"),
) as Workflow
const job = (name: string): Job => {
  const found = publish.jobs[name]
  if (!found) throw new Error(`missing job ${name}`)
  return found
}
const step = (jobName: string, name: string): Step => {
  const found = job(jobName).steps?.find((entry) => entry.name === name)
  if (!found) throw new Error(`${jobName} has no step ${name}`)
  return found
}
const INCIDENT = "https://github.com/code-yeongyu/oh-my-openagent/issues/15779"
const GH_STUB = [
  "gh() {",
  '  local login="${2#*/collaborators/}"; login="${login%/permission}"',
  '  local entry; for entry in $ROLES; do [ "${entry%%=*}" = "$login" ] && { printf "%s\\n" "${entry#*=}"; return 0; }; done',
  '  printf "none\\n"',
  "}",
  "",
].join("\n")

const scratch: string[] = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function admit(overrides: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), "emergency-gate-"))
  scratch.push(root)
  const script = join(root, "step.sh")
  writeFileSync(script, GH_STUB + (step("gate-reuse", "Admit the emergency release").run ?? ""))
  const env = {
    PATH: process.env.PATH ?? "",
    GITHUB_STEP_SUMMARY: join(root, "summary.md"),
    GITHUB_OUTPUT: join(root, "output"),
    REPOSITORY: "o/r",
    EMERGENCY_PRS: "15700",
    EMERGENCY_BASE_TAG: "",
    EMERGENCY_REASON: "crash at start",
    EMERGENCY_INCIDENT: INCIDENT,
    SOURCE_SHA: "",
    CI_BASIS_RECEIPT: "",
    LAZYCODEX_ONLY: "false",
    OPERATOR_DARWIN_ARTIFACTS: "",
    PLATFORM_RED_WAIVER: "",
    PREPARED_RELEASE_SHA: "",
    ACTOR: "owner",
    TRIGGERING_ACTOR: "lane",
    ROLES: "owner=admin lane=maintain writer=write",
    ...overrides,
  }
  const result = spawnSync("bash", [script], { env, encoding: "utf8", cwd: root })
  return { status: result.status, errors: result.stdout.split("\n").filter((line) => line.startsWith("::error::")) }
}

describe("emergency admission (publish.yml gate-reuse)", () => {
  test.each([
    [{ EMERGENCY_PRS: "" }, "emergency_prs is empty"],
    [{ EMERGENCY_REASON: " " }, "emergency_reason is empty"],
    [{ EMERGENCY_INCIDENT: "https://example.com/1" }, "emergency_incident must be an issue URL"],
    [{ SOURCE_SHA: "a".repeat(40) }, "cannot be combined with source_sha"],
    [{ CI_BASIS_RECEIPT: "r" }, "cannot be combined with ci_basis_receipt"],
    [{ LAZYCODEX_ONLY: "true" }, "cannot be combined with lazycodex_only"],
    [
      { OPERATOR_DARWIN_ARTIFACTS: "operator-darwin-111111111111" },
      "cannot be combined with operator_darwin_artifacts",
    ],
    [
      { PLATFORM_RED_WAIVER: "https://github.com/o/r/issues/1#issuecomment-2" },
      "cannot be combined with platform_red_waiver",
    ],
    [{ TRIGGERING_ACTOR: "writer" }, "writer has repository role 'write'"],
  ])("refuses %o with its own error before any git or registry work", (overrides, expected) => {
    const outcome = admit(overrides)
    expect(outcome.status).toBe(1)
    expect(outcome.errors).toHaveLength(1)
    expect(outcome.errors[0]).toContain(expected)
  })
})

describe("emergency wiring", () => {
  test("skips the pin's own CI run, the dev platform-red refusal and the CI wait, and nothing else in gate-reuse", () => {
    expect(job("pin-ci").if).toContain("inputs.emergency_prs == ''")
    expect(step("gate-reuse", "Refuse while a dev macOS/Windows job is red").if).toBe("inputs.emergency_prs == ''")
    expect(step("gate-reuse", "Require successful CI for prepared release source").if).toBe(
      "inputs.emergency_prs == ''",
    )
  })

  test("publishes the emergency stamp from hotfix/v<version> without the release-state PR, and passes the admission to the child", () => {
    expect(step("prepare-release-state", "Publish prepared release state").if).toContain("inputs.emergency_prs == ''")
    expect(step("prepare-release-state", "Publish the emergency source").if).toContain(
      "steps.emergency.outputs.source_sha != ''",
    )
    const dispatch =
      step("dispatch-provenance-safe-publish", "Tag prepared source and dispatch provenance-safe publish").run ?? ""
    for (const input of ["emergency_prs", "emergency_base_tag", "emergency_reason", "emergency_incident"])
      expect(dispatch).toContain(`${input}=`)
  })

  test("runs the merge-back and the full matrix only after the release, and no publisher waits on them", () => {
    for (const name of ["emergency-land", "emergency-verify"]) {
      expect(job(name).needs).toContain("release")
      expect(job(name).if).toContain("needs.release.result == 'success'")
      const dependents = Object.entries(publish.jobs).filter(([, definition]) =>
        (definition.needs ?? []).includes(name),
      )
      expect(dependents.map(([other]) => other)).toEqual([])
    }
  })
})

describe("planEmergencyDispatch (script/emergency-release.ts)", () => {
  const plan = (overrides: Partial<Parameters<typeof planEmergencyDispatch>[0]> = {}) =>
    planEmergencyDispatch({
      prs: "15700",
      reason: "crash at start",
      incident: INCIDENT,
      repo: "code-yeongyu/oh-my-openagent",
      pullRequest: () => ({ merged: true, state: "closed", base: "dev" }),
      tagExists: () => true,
      ...overrides,
    })

  test("builds the gh workflow run line on dev with every emergency input", () => {
    expect(plan({ base: "v5.1.89" })).toEqual({
      refusals: [],
      args: [
        "workflow",
        "run",
        "publish.yml",
        "--repo",
        "code-yeongyu/oh-my-openagent",
        "--ref",
        "dev",
        "-f",
        "bump=patch",
        "-f",
        "emergency_prs=15700",
        "-f",
        "emergency_reason=crash at start",
        "-f",
        `emergency_incident=${INCIDENT}`,
        "-f",
        "emergency_base_tag=v5.1.89",
      ],
    })
  })

  test("refuses locally what the workflow would refuse", () => {
    const { refusals } = plan({
      reason: "",
      incident: "x",
      base: "v9.9.9",
      tagExists: () => false,
      pullRequest: () => ({ merged: false, state: "open", base: "dev" }),
    })
    expect(refusals).toEqual([
      "#15700 is open; merge it to dev first",
      "--reason is required: one line on why this cannot wait for a normal release",
      "--incident must be an issue URL like https://github.com/code-yeongyu/oh-my-openagent/issues/123",
      "--base v9.9.9 does not exist on code-yeongyu/oh-my-openagent",
    ])
  })
})
