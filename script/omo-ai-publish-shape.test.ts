/// <reference types="bun-types" />

import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { data, Evaluator, Lexer, Parser } from "@actions/expressions"
import { runStep as runWorkflowStep } from "./fixtures/publish-beta-workflow"
import { POSIX_WORKFLOW_ONLY } from "./fixtures/workflow-shell"
import { resolveReleaseVersion } from "./release-version.mjs"

const workflowPath = new URL("../.github/workflows/publish.yml", import.meta.url)
// Windows checks YAML out with CRLF, and the byte-pinned markers below are written with LF, so
// the text is normalized once instead of every marker carrying both spellings.
const workflowText = readFileSync(workflowPath, "utf8").replace(/\r\n/g, "\n")
const workflow = Bun.YAML.parse(workflowText) as Workflow

interface Step {
  name?: string
  id?: string
  uses?: string
  if?: string
  env?: Record<string, unknown>
  run?: string
  "working-directory"?: string
}

interface Job {
  concurrency?: { group: string; "cancel-in-progress": boolean }
  needs?: string[]
  if?: string
  uses?: string
  with?: Record<string, unknown>
  outputs?: Record<string, unknown>
  steps?: Step[]
}

interface Workflow {
  concurrency?: string | { group?: string; "cancel-in-progress"?: boolean }
  jobs?: Record<string, Job>
}

function job(name: string): Job {
  const value = workflow.jobs?.[name]
  if (!value) throw new Error(`missing job: ${name}`)
  return value
}

function steps(jobName: string): Step[] {
  return job(jobName).steps ?? []
}

function namedStep(jobName: string, name: string): Step {
  const value = steps(jobName).find((step) => step.name === name)
  if (!value) throw new Error(`missing step: ${jobName}/${name}`)
  return value
}

function namedStepAnywhere(name: string): Step {
  const found = Object.values(workflow.jobs ?? {})
    .flatMap((j) => j.steps ?? [])
    .filter((step) => step.name === name)
  if (found.length !== 1) throw new Error("expected exactly one step named " + name + ", found " + found.length)
  return found[0] as Step
}

describe("omo-ai publish workflow shape", () => {
  test("requires tarball readiness before live install", () => {
    const readinessRun = namedStep("omo-ai-readiness", "Wait for omo-ai registry readiness").run ?? ""
    expect(readinessRun).toContain('npm view --prefer-online "omo-ai@$OMO_AI_VERSION" dist.tarball')
    expect(readinessRun).toContain(
      'curl --fail --silent --location --connect-timeout 10 --max-time 15 --head --output /dev/null "$TARBALL_URL"',
    )
  })

  test("preserves an explicit prerelease version and derives its beta dist tag", () => {
    // given
    const versionRun = namedStep("release-metadata", "Calculate version").run ?? ""

    // when
    const explicitVersionPrecedesBump =
      versionRun.indexOf('VERSION="$RAW_VERSION"') < versionRun.indexOf('if [ -z "$VERSION" ]')

    // then
    expect(explicitVersionPrecedesBump).toBe(true)
    expect(versionRun).toContain('METADATA=$(node script/release-version.mjs "$VERSION")')
    expect(resolveReleaseVersion("5.0.0-beta.62", false)).toEqual({ version: "5.0.0-beta.62", distTag: "beta" })
  })

  test("keeps trusted publishing unconditional and delegates validated channel metadata", () => {
    const preflightRun = namedStep("preflight-trust", "Verify trusted publisher for release packages").run ?? ""

    expect(preflightRun).toContain("ALL_PACKAGES=(oh-my-opencode oh-my-openagent)")
    expect(preflightRun).toContain(`if [ "\${SKIP_OMO_AI}" != "true" ]; then`)
    expect(preflightRun).toContain("ALL_PACKAGES+=(omo-ai)")
    expect(preflightRun).toContain("docs/reference/omo-ai-publishing.md")
    expect(preflightRun).toContain(`node script/preflight-trust.mjs "\${ALL_PACKAGES[@]}"`)
    const versionRun = namedStep("release-metadata", "Calculate version").run ?? ""
    expect(versionRun).toContain("DIST_TAG=$(printf '%s\\n' \"$METADATA\" | awk -F= '$1 == \"dist_tag\" { print $2 }')")
    expect(resolveReleaseVersion("5.0.0", false).distTag).toBe("")
    expect(resolveReleaseVersion("5.0.0-rc.1", false).distTag).toBe("rc")
  })

  test("exposes an explicit temporary skip_omo_ai beta-only input", () => {
    const input = (
      workflow as {
        on?: { workflow_dispatch?: { inputs?: Record<string, { default?: unknown; description?: string }> } }
      }
    ).on?.workflow_dispatch?.inputs?.skip_omo_ai
    expect(input?.default).toBe(false)
    expect(input?.description).toContain("get.omo.dev channels still move")

    const metadataGuard = namedStep("release-metadata", "Refuse unsafe omo-ai skip modes").run ?? ""
    expect(metadataGuard).toContain("SKIP_OMO_AI")
    expect(metadataGuard).toContain("CHANNEL:-stable")
    expect(metadataGuard).toContain("skip_omo_ai=true is allowed only for channel=beta")
  })

  test("skips only omo-ai publication and waits, while the installer channel still follows the release", () => {
    const packOmoAi = namedStep("pack-main", "Pack omo-ai")
    expect(packOmoAi.if).toContain("inputs.skip_omo_ai != true")
    expect(packOmoAi.run).toContain('release_pack omo-ai "$OMO_AI_VERSION"')
    expect(job("publish-main").if).toContain("needs.pack-main.result == 'success'")
    expect(namedStep("publish-main", "Upload main packages").env).toMatchObject({
      MANIFEST: `\${{ needs.pack-main.outputs.manifest || needs.pack-main-early.outputs.manifest }}`,
      SKIP_OMO_AI: `\${{ inputs.skip_omo_ai }}`,
      OMO_AI_DIST_TAG: `\${{ needs.release-metadata.outputs.omo_ai_dist_tag }}`,
    })

    const registry = namedStep("registry-wait", "Wait for every published package on the registry").run ?? ""
    expect(registry).toContain("SKIP_OMO_AI")
    expect(registry).toContain('SPECS+=("omo-ai@$OMO_AI_VERSION")')

    expect(job("move-omo-ai-beta").if).toContain("inputs.skip_omo_ai != true")
    expect(job("post-publish-verify").if).toContain(
      "inputs.skip_omo_ai == true || needs.move-omo-ai-beta.result == 'success'",
    )
    expect(job("installer-mirror").if).not.toContain("skip_omo_ai")
    expect(job("installer-mirror-beta").if).toContain("inputs.skip_omo_ai != true")
    expect(job("promote").steps?.find((step) => step.id === "move")?.env?.SKIP_OMO_AI).toBe(
      `\${{ inputs.skip_omo_ai }}`,
    )

    const dispatchRun =
      namedStep("dispatch-provenance-safe-publish", "Tag prepared source and dispatch provenance-safe publish").run ??
      ""
    expect(dispatchRun).toContain("accepts_skip_omo_ai")
    expect(dispatchRun).toContain(`source_args+=(-f "skip_omo_ai=\${SKIP_OMO_AI:-false}")`)
  })

  test("pins the release-notes deny list and its fail-closed flag on both notes steps", () => {
    const notesSteps = [
      namedStepAnywhere("Verify the release notes exist on the prepared source"),
      namedStepAnywhere("Render the release notes"),
    ]
    for (const step of notesSteps) {
      expect(step.env?.RELEASE_NOTES_PRIVATE_NAMES).toBe(`\${{ secrets.RELEASE_NOTES_PRIVATE_NAMES }}`)
      expect(step.env?.CI_RELEASE_NOTES_REQUIRE_DENY).toBe("1")
    }
  })
})

const repoRoot = fileURLToPath(new URL("../", import.meta.url))
const actionsExpression = (inner: string): string => `\${{ ${inner} }}`

describe.skipIf(POSIX_WORKFLOW_ONLY)("temporary beta package selection (#17310)", () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  const record = `node() { printf '%s\\n' "$@" >> "$CALLS"; }
curl() { printf '%s\\n' "$@" >> "$CALLS"; printf '404'; }`
  const guard = namedStep("release-metadata", "Refuse unsafe omo-ai skip modes")
  const promote = namedStep("promote", "Refuse a dry-run promotion")
  test.each([false, true])("#given a beta #when skip_omo_ai=%s #then only the chosen packages reach npm", (skip) => {
    const env = {
      CHANNEL: "beta",
      SKIP_OMO_AI: String(skip),
      VERSION: "5.1.166",
      OMO_AI_VERSION: "5.1.166",
      PUBLISH_LAZYCODEX: "true",
      LAZYCODEX_ONLY: "false",
      EMERGENCY_PRS: "",
    }
    const preflight = namedStep("preflight-trust", "Verify trusted publisher for release packages")
    const registry = namedStep("registry-wait", "Wait for every published package on the registry")
    const metadata = namedStep("release-metadata", "Calculate omo-ai metadata")
    for (const step of [preflight, registry, metadata, guard]) {
      expect(step.env?.SKIP_OMO_AI).toBe(`\${{ inputs.skip_omo_ai }}`)
    }
    expect(runWorkflowStep(roots, guard.run ?? "", env).status).toBe(0)
    const trust = runWorkflowStep(roots, preflight.run ?? "", env, record)
    const wait = runWorkflowStep(roots, registry.run ?? "", env, record)
    const probe = runWorkflowStep(roots, metadata.run ?? "", env, record)
    for (const result of [trust, wait, probe]) expect(result.status, result.text).toBe(0)
    const names = ["oh-my-opencode", "oh-my-openagent", ...(skip ? [] : ["omo-ai"]), "lazycodex-ai"]
    const platforms = Object.keys(JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")).optionalDependencies)
    expect(trust.calls.trim().split("\n").slice(1).sort()).toEqual([...names, ...platforms].sort())
    expect(wait.calls.trim().split("\n")).toEqual([
      "script/wait-registry-versions.mjs",
      "--platform-packages",
      env.VERSION,
      ...names.map((name) => `${name}@${env.VERSION}`),
    ])
    expect(probe.calls.includes("registry.npmjs.org/omo-ai/")).toBe(!skip)
    expect(trust.summary.includes("skipped: omo-ai (skip_omo_ai=true, #17310)")).toBe(skip)
  })

  test("#given an unsafe skip mode or the incomplete cut #when dispatched #then refuse before writes", () => {
    const env = {
      SKIP_OMO_AI: "true",
      CHANNEL: "beta",
      EMERGENCY_PRS: "",
      LAZYCODEX_ONLY: "false",
    }
    for (const input of [{ CHANNEL: "stable" }, { EMERGENCY_PRS: "123" }, { LAZYCODEX_ONLY: "true" }]) {
      const result = runWorkflowStep(roots, guard.run ?? "", { ...env, ...input })
      expect(result.status).toBe(1)
      expect(result.text).toContain("::error::")
    }
    for (const [version, expected] of [
      ["5.1.165", 1],
      ["5.1.166", 0],
    ] as const) {
      expect(runWorkflowStep(roots, promote.run ?? "", { VERSION: version, DRY_RUN: "false" }).status).toBe(expected)
    }
  })
})

// Runs a workflow step's real script with `npm` stubbed: `npm view` answers from LATEST/BETA (VIEW_FAIL=1 fails the
// dist-tags lookup, ADD_FAIL=1 fails `npm dist-tag add`), `sleep` returns at once, and every npm call is recorded.
// A successful `npm dist-tag add` records the moved beta; `dist-tags.beta` reads keep answering the old BETA for the
// first BETA_LAG reads (registry lag), then the moved version, else BETA_SETTLED, else BETA.
// RUNNER_TEMP is its own directory, so `runnerTemp` lists exactly what the step left behind there.
function runStep(
  run: string,
  env: Record<string, string>,
): {
  status: number | null
  stderr: string
  stdout: string
  calls: string[]
  runnerTemp: { name: string; content: string }[]
} {
  const dir = mkdtempSync(join(tmpdir(), "omo-ai-beta-"))
  const calls = join(dir, "calls")
  const runnerTempDir = join(dir, "runner-temp")
  mkdirSync(runnerTempDir)
  const stub = [
    "npm() {",
    `  printf '%s\\n' "$*" >> "$CALLS"`,
    `  case "$*" in`,
    `    "dist-tag add "*) [ "\${ADD_FAIL:-}" != 1 ] || return 1`,
    `      spec="\${*: -2:1}"; printf '%s\\n' "\${spec#omo-ai@}" > "$CALLS.moved" ;;`,
    `    *"--json omo-ai dist-tags") [ "\${VIEW_FAIL:-}" != 1 ] || return 1`,
    `      b="$BETA"; ctr="$CALLS.json-reads"; [ -f "$CALLS.moved" ] || ctr="$CALLS.json-reads-unmoved"; reads=$(( $(cat "$ctr" 2>/dev/null || echo 0) + 1 )); echo "$reads" > "$ctr"`,
    `      if [ ! -f "$CALLS.moved" ] && [ -n "\${BETA_SETTLED:-}" ] && [ "$reads" -gt "\${BETA_LAG:-0}" ]; then b="$BETA_SETTLED"; fi`,
    `      if [ -f "$CALLS.moved" ]; then`,
    `        if [ -n "\${AFTER_BETA:-}" ]; then b="$AFTER_BETA"; elif [ "$reads" -gt "\${BETA_LAG:-0}" ]; then b=$(cat "$CALLS.moved"); fi; fi`,
    `      rc=""; [ -z "\${RC:-}" ] || rc=",\\"rc\\":\\"$RC\\""`,
    `      if [ -n "$b" ]; then printf '{"latest":"%s","beta":"%s"%s}\\n' "$LATEST" "$b" "$rc"; else printf '{"latest":"%s"%s}\\n' "$LATEST" "$rc"; fi ;;`,
    `    *dist-tags.latest*) printf '%s\\n' "$LATEST" ;;`,
    `    *dist-tags.beta*) reads=$(( $(cat "$CALLS.beta-reads" 2>/dev/null || echo 0) + 1 )); echo "$reads" > "$CALLS.beta-reads"`,
    `      if [ "$reads" -le "\${BETA_LAG:-0}" ]; then printf '%s\\n' "$BETA"`,
    `      elif [ -f "$CALLS.moved" ]; then cat "$CALLS.moved"`,
    `      else printf '%s\\n' "\${BETA_SETTLED:-$BETA}"; fi ;;`,
    "  esac",
    "}",
    "sleep() { :; }",
    "",
  ].join("\n")
  try {
    const result = spawnSync("bash", ["-c", `${stub}${run}`], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, CALLS: calls, RUNNER_TEMP: runnerTempDir, ...env },
    })
    const recorded = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) : []
    const runnerTemp = readdirSync(runnerTempDir, { recursive: true, encoding: "utf8" })
      .filter((name) => statSync(join(runnerTempDir, name)).isFile())
      .map((name) => ({ name, content: readFileSync(join(runnerTempDir, name), "utf8") }))
    return { status: result.status, stderr: result.stderr, stdout: result.stdout, calls: recorded, runnerTemp }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe("beta follows latest on a stable release (#12987)", () => {
  const betaMove = namedStep("move-omo-ai-beta", "Move omo-ai beta up to the stable release")

  test("the beta move runs after the readiness wait and before the guard, for a stable release and not gated on already_published", () => {
    // publish-main gates the GitHub release, so a beta-tag hiccup there would strand an already-published version.
    expect(steps("publish-main").map((step) => step.name)).not.toContain("Move omo-ai beta up to the stable release")
    // The npm token stays in move-omo-ai-beta, which installs nothing; post-publish-verify, which installs the published
    // packages, guards the dist-tags after it (#16569).
    expect(job("move-omo-ai-beta").needs).toContain("omo-ai-readiness")
    expect(job("move-omo-ai-beta").if).toContain("needs.omo-ai-readiness.result == 'success'")
    expect(JSON.stringify(job("omo-ai-readiness"))).not.toContain("NODE_AUTH_TOKEN")
    expect(steps("post-publish-verify").map((step) => step.name)).toContain("Guard omo-ai dist-tags")
    expect(steps("post-publish-verify").map((step) => step.name)).not.toContain(
      "Move omo-ai beta up to the stable release",
    )
    const verifyNeeds = job("post-publish-verify").needs ?? []
    expect(verifyNeeds).toContain("move-omo-ai-beta")
    const condition = betaMove.if ?? ""
    expect(condition).toContain("needs.release-metadata.outputs.omo_ai_dist_tag == 'latest'")
    expect(condition).not.toContain("already_published")
    expect(condition).toContain("inputs.lazycodex_only != true")
    expect(betaMove.env?.NODE_AUTH_TOKEN).toBe(actionsExpression("secrets.NODE_AUTH_TOKEN"))
  })

  test("neither beta step is gated on already_published, so a re-run of a published release still repairs beta (#13148)", () => {
    expect(betaMove.if ?? "").not.toContain("already_published")
    expect(namedStep("post-publish-verify", "Guard omo-ai dist-tags").if ?? "").not.toContain("already_published")
  })

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "the dist-tag guard fails a stale beta even when the release was already published (#13148)",
    () => {
      const guard = namedStep("post-publish-verify", "Guard omo-ai dist-tags").run ?? ""
      const result = runStep(guard, {
        OMO_AI_VERSION: "5.1.66",
        OMO_AI_DIST_TAG: "latest",
        ALREADY_PUBLISHED: "true",
        LATEST: "5.1.66",
        BETA: "5.1.0",
      })
      expect(result.status).toBe(1)
      expect(result.stdout).toContain("older than latest 5.1.66")
    },
  )

  test("#given a pending stable release #when a trigger and a sweep arrive #then only beta selectors compete for the same pending slot (#16694)", () => {
    const group = workflow.concurrency
    if (typeof group !== "string") throw new Error("expected workflow-wide concurrency")
    const key = (event: string, channel: string, ref = "refs/heads/dev", dry_run = false, template = group) => {
      const context = JSON.parse(
        JSON.stringify({ github: { workflow: "publish", event_name: event, ref }, inputs: { channel, dry_run } }),
        data.reviver,
      )
      return template.replace(/\$\{\{([^}]+)\}\}/g, (_, expression: string) => {
        const { tokens } = new Lexer(expression).lex()
        const tree = new Parser(tokens, ["github", "inputs"], []).parse()
        return new Evaluator(tree, context).evaluate().coerceString()
      })
    }

    // The release writers still share the ref lock (#13149). A tag child must not wait on its own parent.
    const stable = key("workflow_dispatch", "stable")
    expect(stable).toBe("publish-refs/heads/dev")
    expect(key("workflow_dispatch", "beta")).toBe(stable)
    expect(key("workflow_dispatch", "stable", "refs/tags/v5.1.160")).not.toBe(stable)
    expect(workflowText).not.toContain("cancel-in-progress: true")

    // GitHub replaces an older pending run in the same group before any job or skip step can run.
    const pending = new Map([[stable, "stable"]])
    pending.set(key("workflow_run", ""), "B1")
    pending.set(key("schedule", ""), "sweep")
    pending.set(key("workflow_run", ""), "B2")
    expect([...pending.values()]).toEqual(["stable", "B2"])

    // A dry dispatch competes neither for a real ref nor for the stamp writer's pending slot.
    for (const ref of ["refs/heads/dev", "refs/heads/feature", "refs/tags/v5.1.160"]) {
      expect(key("workflow_dispatch", "beta", ref)).toBe("publish-" + ref)
      expect(key("workflow_dispatch", "beta", ref, true)).toBe("publish-dry-" + ref)
    }
    const stamp = job("prepare-release-state").concurrency
    expect(stamp?.["cancel-in-progress"]).toBe(false)
    expect(key("workflow_dispatch", "stable", undefined, false, stamp?.group)).toBe("publish-cut-to-tag")
    expect(key("workflow_dispatch", "stable", undefined, true, stamp?.group)).toBe("publish-dry-cut-to-tag")
    expect(job("dispatch-provenance-safe-publish").concurrency?.group).toBe("publish-cut-to-tag")
    expect(job("dispatch-provenance-safe-publish").if).toContain("inputs.dry_run != true")
    expect(workflow.jobs?.["release-probe"]).toBeUndefined()
    for (const name of ["release-pool", "dry-pack", "dry-verify"]) {
      expect(job(name).concurrency).toBeUndefined()
    }
  })

  test.skipIf(POSIX_WORKFLOW_ONLY).each([
    { beta: "5.1.0", moved: true },
    { beta: "", moved: true },
    { beta: "5.1.66", moved: false },
    { beta: "5.2.0-0.beta.1", moved: false },
  ])("publishing 5.1.66 with beta at '$beta' sets beta >= latest (moved: $moved)", ({ beta, moved }) => {
    const result = runStep(betaMove.run ?? "", {
      OMO_AI_VERSION: "5.1.66",
      LATEST: "5.1.66",
      BETA: beta,
      NODE_AUTH_TOKEN: "dummy",
    })
    expect(result.status).toBe(0)
    const tagWrites = result.calls.filter((call) => call.startsWith("dist-tag"))
    if (moved) {
      expect(tagWrites).toHaveLength(1)
      expect(tagWrites[0]).toMatch(/^dist-tag add --userconfig \S+ omo-ai@5\.1\.66 beta$/)
    } else {
      expect(tagWrites).toEqual([])
    }
  })

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "after a successful move the step waits until beta reads back the moved version",
    () => {
      const result = runStep(betaMove.run ?? "", {
        OMO_AI_VERSION: "5.1.66",
        LATEST: "5.1.66",
        BETA: "5.1.0",
        BETA_LAG: "2",
        NODE_AUTH_TOKEN: "dummy",
      })
      expect(result.status).toBe(0)
      // one dist-tags read before the write, then re-reads until the moved beta is visible
      expect(result.calls.filter((call) => call.includes("--prefer-online --json omo-ai dist-tags"))).toHaveLength(4)
      expect(result.stdout).toContain("omo-ai beta reads 5.1.66 (attempt 3/5)")
      expect(result.stdout).not.toContain("::warning::")
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "a beta read-back that never converges is bounded and fails with the exact repair command (#13149)",
    () => {
      const result = runStep(betaMove.run ?? "", {
        OMO_AI_VERSION: "5.1.66",
        LATEST: "5.1.66",
        BETA: "5.1.0",
        BETA_LAG: "99",
        NODE_AUTH_TOKEN: "dummy",
      })
      expect(result.status).toBe(1)
      expect(result.calls.filter((call) => call.includes("--prefer-online --json omo-ai dist-tags"))).toHaveLength(6)
      expect(result.stdout).toContain("::error::")
      expect(result.stdout).toContain("npm dist-tag add omo-ai@5.1.66 beta")
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "a beta moved further forward by someone else after our write is logged and left alone (#13149)",
    () => {
      const result = runStep(betaMove.run ?? "", {
        OMO_AI_VERSION: "5.1.66",
        LATEST: "5.1.66",
        BETA: "5.1.0",
        AFTER_BETA: "5.2.0-0.beta.1",
        NODE_AUTH_TOKEN: "dummy",
      })
      expect(result.status).toBe(0)
      expect(result.stdout).toContain("moved forward")
      expect(result.stdout).not.toContain("::error::")
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY).each<{ name: string; env: Record<string, string> }>([
    { name: "success", env: { BETA: "5.1.0" } },
    { name: "write failure", env: { BETA: "5.1.0", ADD_FAIL: "1" } },
    { name: "lookup failure", env: { BETA: "", VIEW_FAIL: "1" } },
  ])("after a $name the runner temp dir holds no npmrc and no raw token", ({ env }) => {
    const token = "npm_test-token-value-12987"
    const result = runStep(betaMove.run ?? "", {
      OMO_AI_VERSION: "5.1.66",
      LATEST: "5.1.66",
      NODE_AUTH_TOKEN: token,
      ...env,
    })
    expect(result.status).toBe(0)
    expect(result.runnerTemp.map((file) => file.name).filter((name) => name.includes("npmrc"))).toEqual([])
    expect(result.runnerTemp.filter((file) => file.content.includes(token))).toEqual([])
    expect(result.stdout).not.toContain(token)
    expect(result.stderr).not.toContain(token)
  })

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "a failed dist-tags lookup is retried, never read as a missing beta, and leaves beta untouched with a warning",
    () => {
      const result = runStep(betaMove.run ?? "", {
        OMO_AI_VERSION: "5.1.66",
        LATEST: "5.1.66",
        BETA: "",
        VIEW_FAIL: "1",
        NODE_AUTH_TOKEN: "dummy",
      })
      expect(result.status).toBe(0)
      expect(result.calls.filter((call) => call.includes("dist-tags"))).toHaveLength(3)
      expect(result.calls.filter((call) => call.startsWith("dist-tag"))).toEqual([])
      expect(result.stdout).toContain("::warning::")
      expect(result.stdout).not.toContain("::error::")
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "a failed beta move warns instead of failing, leaving the dist-tag guard as the hard check",
    () => {
      const result = runStep(betaMove.run ?? "", {
        OMO_AI_VERSION: "5.1.66",
        LATEST: "5.1.66",
        BETA: "5.1.0",
        ADD_FAIL: "1",
        NODE_AUTH_TOKEN: "dummy",
      })
      expect(result.status).toBe(0)
      expect(result.calls.filter((call) => call.startsWith("dist-tag add"))).toHaveLength(5)
      expect(result.stdout).toContain("::warning::")
      expect(result.stdout).not.toContain("::error::")
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY).each([
    { distTag: "latest", beta: "5.1.0", passes: false },
    { distTag: "latest", beta: "", passes: false },
    { distTag: "latest", beta: "5.1.66", passes: true },
    { distTag: "latest", beta: "5.2.0-0.beta.1", passes: true },
    { distTag: "latest", beta: "5.2.0-0.beta.1", rc: "5.2.0-0.rc.1", passes: false },
    { distTag: "latest", beta: "5.2.0-0.rc.2", rc: "5.2.0-0.rc.1", passes: true },
  ])(
    "the dist-tag guard with latest 5.1.66, beta '$beta' and rc '$rc' passes: $passes",
    ({ distTag, beta, rc, passes }) => {
      const guard = namedStep("post-publish-verify", "Guard omo-ai dist-tags").run ?? ""
      const result = runStep(guard, {
        OMO_AI_VERSION: "5.1.66",
        OMO_AI_DIST_TAG: distTag,
        ALREADY_PUBLISHED: "false",
        LATEST: "5.1.66",
        BETA: beta,
        RC: rc ?? "",
      })
      expect(result.status).toBe(passes ? 0 : 1)
      if (!passes) expect(result.stdout).toContain("older than latest 5.1.66")
      if (!passes && rc) expect(result.stdout).toContain("move beta to " + rc)
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)("the dist-tag guard re-reads a lagging beta until it reaches latest", () => {
    const guard = namedStep("post-publish-verify", "Guard omo-ai dist-tags").run ?? ""
    const result = runStep(guard, {
      OMO_AI_VERSION: "5.1.66",
      OMO_AI_DIST_TAG: "latest",
      ALREADY_PUBLISHED: "false",
      LATEST: "5.1.66",
      BETA: "5.1.0",
      BETA_LAG: "3",
      BETA_SETTLED: "5.1.66",
    })
    expect(result.status).toBe(0)
    expect(result.calls.filter((call) => call.includes("--json omo-ai dist-tags"))).toHaveLength(4)
    expect(result.stdout).not.toContain("::error::")
  })

  test.skipIf(POSIX_WORKFLOW_ONLY)(
    "the dist-tag guard fails after a bounded number of reads when beta never reaches latest",
    () => {
      const guard = namedStep("post-publish-verify", "Guard omo-ai dist-tags").run ?? ""
      const result = runStep(guard, {
        OMO_AI_VERSION: "5.1.66",
        OMO_AI_DIST_TAG: "latest",
        ALREADY_PUBLISHED: "false",
        LATEST: "5.1.66",
        BETA: "5.1.0",
        BETA_LAG: "99",
        BETA_SETTLED: "5.1.66",
      })
      expect(result.status).toBe(1)
      expect(result.calls.filter((call) => call.includes("--json omo-ai dist-tags"))).toHaveLength(5)
      expect(result.stdout).toContain("::error::omo-ai beta points to 5.1.0, older than latest 5.1.66")
    },
  )

  test.skipIf(POSIX_WORKFLOW_ONLY)("the dist-tag guard leaves a prerelease's older beta alone", () => {
    const guard = namedStep("post-publish-verify", "Guard omo-ai dist-tags").run ?? ""
    const result = runStep(guard, {
      OMO_AI_VERSION: "5.2.0-0.beta.2",
      OMO_AI_DIST_TAG: "beta",
      ALREADY_PUBLISHED: "false",
      LATEST: "5.1.66",
      BETA: "5.2.0-0.beta.2",
    })
    expect(result.status).toBe(0)
  })

  test("a stable release moves get.omo.dev channels/beta beside channels/latest, once the assets are mirrored and npm is verified", () => {
    const mirrorBeta = job("installer-mirror-beta")
    expect(mirrorBeta.uses).toBe("./.github/workflows/installer-mirror.yml")
    expect(mirrorBeta.with).toEqual({
      tag: `v${actionsExpression("needs.release-metadata.outputs.version")}`,
      channel: "beta",
      dry_run: false,
    })
    for (const channelJob of [mirrorBeta, job("installer-mirror")]) {
      expect(channelJob.needs).toEqual(expect.arrayContaining(["installer-mirror-assets", "post-publish-verify"]))
      expect(channelJob.if).toContain("needs.installer-mirror-assets.result == 'success'")
      expect(channelJob.if).toContain("needs.post-publish-verify.result == 'success'")
    }
    expect(mirrorBeta.needs).not.toContain("installer-mirror")
    expect(mirrorBeta.if).toContain("needs.release-metadata.outputs.omo_ai_dist_tag == 'latest'")
  })

  test("the assets are mirrored beside post-publish-verify and move no channel", () => {
    const assets = job("installer-mirror-assets")
    expect(assets.uses).toBe("./.github/workflows/installer-mirror.yml")
    expect(assets.with).toEqual({
      tag: `v${actionsExpression("needs.release-metadata.outputs.version")}`,
      channel: "none",
      dry_run: false,
    })
    expect(assets.needs).toContain("release")
    expect(assets.needs).not.toContain("post-publish-verify")
  })

  test("the registry wait runs beside the release job and gates only the announcement, not verification or the installer channel", () => {
    const wait = job("registry-wait")
    expect(wait.needs).toContain("publish-main")
    expect(wait.needs).not.toContain("release")
    expect(steps("registry-wait").map((step) => step.name)).toContain(
      "Wait for every published package on the registry",
    )
    // #15400: the wrapper packages alone hit npm's ~55-minute processing step; the installer channel follows
    // post-publish-verify, which waits for omo-ai itself, so neither may wait on every package.
    for (const name of ["post-publish-verify", "installer-mirror", "installer-mirror-beta"]) {
      expect(job(name).needs).not.toContain("registry-wait")
      expect(job(name).if).not.toContain("needs.registry-wait")
    }
    expect(job("release-announce").needs).toContain("registry-wait")
    expect(job("release-announce").if).toContain("needs.registry-wait.result == 'success'")
  })
})
