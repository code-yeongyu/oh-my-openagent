import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import type { CiMode } from "./ci-fast-path.mjs"
import { jobScript, planWholeRun, SHARDS, wholeRunArguments } from "./ci-whole-run-plan"
import { classifyPullRequest } from "./ci-whole-run-mode"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const ciYml = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8")
const linuxOnly: CiMode = {
  generatedReleasePush: false,
  webOnly: false,
  runHeavy: true,
  fullMatrix: false,
  runTests: true,
  runtimeTouching: true,
}
const options = { sha: "0".repeat(40), base: "dev", repo: "code-yeongyu/oh-my-openagent", mode: linuxOnly }

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

function repoWithChange(
  changedPath: string,
  content = "export const value = 1\n",
  decoy?: string,
): { dir: string; head: string } {
  const dir = mkdtempSync(join(tmpdir(), "omo-whole-run-mode-"))
  git(dir, "init", "-q", "-b", "dev")
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base")
  mkdirSync(join(dir, dirname(changedPath)), { recursive: true })
  writeFileSync(join(dir, changedPath), content)
  if (decoy) {
    mkdirSync(join(dir, dirname(decoy)), { recursive: true })
    writeFileSync(join(dir, decoy), "export const value = 2\n")
  }
  git(dir, "add", ".")
  git(dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "change")
  return { dir, head: git(dir, "rev-parse", "HEAD") }
}

function withJob(yml: string, job: string, body: string): string {
  return yml.replace(/^jobs:\n/m, `jobs:\n  ${job}:\n${body}`)
}

function stepBodies(shard: string | undefined): string[] {
  return [...(shard ?? "").matchAll(/^echo (\S+) \| base64 -d > /gm)].map((match) =>
    Buffer.from(match[1] ?? "", "base64").toString(),
  )
}

function runShard(script: string): { status: number | null; stdout: string } {
  const runnerTemp = mkdtempSync(join(tmpdir(), "omo-whole-run-plan-"))
  try {
    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: { ...process.env, RUNNER_TEMP: runnerTemp },
    })
    return { status: result.status, stdout: result.stdout }
  } finally {
    rmSync(runnerTemp, { recursive: true, force: true })
  }
}

function shardOf(steps: { name: string; body: string }[]): string {
  return `fail=0\n${jobScript("leg", "", steps)}\nexit $fail\n`
}

describe("ci-whole-run-plan", () => {
  test("#given the repository ci.yml #when planned #then the codex-compatibility full leg runs the whole Codex gate", () => {
    // given / when
    const plan = planWholeRun(ciYml, options)

    // then
    expect(plan.shards["codex-full"]).toContain("=== JOB codex-compatibility (ubuntu-latest, full)")
    const steps = stepBodies(plan.shards["codex-full"])
    expect(steps.some((body) => body.includes("bun run test:codex"))).toBe(true)
    expect(steps.some((body) => body.includes("packages/omo-codex/plugin/components/*/"))).toBe(true)
    expect(steps.some((body) => body.includes("ci-codex-platform-node.sh"))).toBe(false)
  })

  test("#given the repository ci.yml #when planned #then every shard leg is replayed with resolved expressions", () => {
    // given / when
    const plan = planWholeRun(ciYml, options)

    // then
    for (const [shard, labels] of Object.entries(SHARDS)) {
      for (const label of labels) expect(plan.shards[shard]).toContain(`=== JOB ${label}`)
      for (const body of stepBodies(plan.shards[shard])) expect(body).not.toContain("${{")
    }
    expect(plan.bunVersion).toMatch(/^\d+\.\d+\.\d+$/)
    expect(plan.setup).toContain(`bun-v${plan.bunVersion}`)
  })

  test("#given a Linux job that is neither replayed nor excluded #when planned #then planning refuses and names it", () => {
    // given
    const yml = withJob(ciYml, "new-linux-gate", "    runs-on: ubuntu-26.04\n    steps:\n      - run: bun test\n")

    // when / then
    expect(() => planWholeRun(yml, options)).toThrow(
      'Linux leg "new-linux-gate" is neither in a shard nor in NOT_REPLAYED',
    )
  })

  test("#given a Linux leg on the configurable runner #when planned without a mapping #then planning refuses", () => {
    // given
    const yml = withJob(
      ciYml,
      "new-matrix-gate",
      "    runs-on: ${{ fromJSON(needs.ci-mode.outputs.linux_runner) }}\n    strategy:\n      matrix:\n        part: [a]\n    steps:\n      - run: bun test\n",
    )

    // when / then
    expect(() => planWholeRun(yml, options)).toThrow('Linux leg "new-matrix-gate (a)" is neither in a shard')
  })

  test("#given ci.yml without the codex-compatibility full leg #when planned #then planning refuses", () => {
    // given
    const yml = ciYml.replace("suite: full", "suite: renamed")

    // when / then
    expect(() => planWholeRun(yml, options)).toThrow(
      'shard leg "codex-compatibility (ubuntu-latest, full)" is not a Linux leg of ci.yml',
    )
  })

  test("#given a ci.yml if: expression that smuggles JavaScript through bracket access #when planned #then nothing runs on the planner and planning refuses", () => {
    // given
    const marker = "__ciWholeRunPlanPoc"
    const payload = `"[]['constructor']['constructor']('globalThis.${marker} = true')()"`
    const yml = ciYml.replace(
      "if: needs.ci-mode.outputs.run_heavy == 'true' && matrix.suite == 'full'",
      `if: ${payload}`,
    )
    expect(yml).not.toBe(ciYml)

    // when / then
    expect(() => planWholeRun(yml, options)).toThrow("cannot evaluate if")
    expect(Reflect.get(globalThis, marker)).toBeUndefined()
  })

  test("#given a platform-sensitive pull request #when planned #then planning refuses because only Linux legs replay", () => {
    // given / when / then
    expect(() => planWholeRun(ciYml, { ...options, mode: { ...linuxOnly, fullMatrix: true } })).toThrow(
      "platform-sensitive pull request",
    )
  })

  test.each([
    ["packages/utils/src/runtime/spawn-wrapper.ts", true],
    ["docs/guide/whole-run.md", false],
  ])(
    "#given a change to %s #when the repository classifier reads base...head #then fullMatrix is %p",
    async (path, expected) => {
      // given
      const { dir, head } = repoWithChange(path)
      try {
        // when
        const mode = await classifyPullRequest(dir, "HEAD~1", head)

        // then
        expect(mode.fullMatrix).toBe(expected)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  test.each([
    [":(icase)src/plat.ts", undefined],
    [":(attr:nope)src/plat.ts", undefined],
    [":(top)other.ts", "other.ts"],
    [":(glob)src/**/x.ts", "src/q/x.ts"],
  ])(
    "#given a platform branch in a file named %s #when the repository classifier reads base...head #then the name is not pathspec magic and fullMatrix is true",
    async (path, decoy) => {
      // given
      const { dir, head } = repoWithChange(path, 'export const isWindows = process.platform === "win32"\n', decoy)
      try {
        // when
        const mode = await classifyPullRequest(dir, "HEAD~1", head)

        // then
        expect(mode.fullMatrix).toBe(true)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )

  test("#given a head with no changes against the base #when classified #then classification refuses", async () => {
    // given
    const { dir, head } = repoWithChange("docs/a.md")
    try {
      // when / then
      await expect(classifyPullRequest(dir, head, head)).rejects.toThrow("no changes between")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test.each(["toString", "constructor", "hasOwnProperty"])(
    "#given a Linux job named %s #when planned without a mapping #then planning refuses",
    (job) => {
      // given
      const yml = withJob(ciYml, job, "    runs-on: ubuntu-26.04\n    steps:\n      - run: bun test\n")

      // when / then
      expect(() => planWholeRun(yml, options)).toThrow(`Linux leg "${job}" is neither in a shard nor in NOT_REPLAYED`)
    },
  )

  test.each([
    ["needs.ci-mode.outputs.constructor", "no modeled value"],
    ["constructor()", "function constructor() is not allowed"],
    ["constructor(github, matrix)", "function constructor() is not allowed"],
  ])("#given if: %s #when planned #then planning refuses", (condition, reason) => {
    // given
    const yml = ciYml.replace(
      "if: needs.ci-mode.outputs.run_heavy == 'true' && matrix.suite == 'full'",
      `if: \${{ ${condition} }}`,
    )
    expect(yml).not.toBe(ciYml)

    // when / then
    expect(() => planWholeRun(yml, options)).toThrow(reason)
  })

  test("#given a failing step before the last one #when the shard runs #then the job fails and later steps do not run", () => {
    // given
    const script = shardOf([
      { name: "fails", body: "false" },
      { name: "later", body: "echo LATER-RAN" },
    ])

    // when
    const result = runShard(script)

    // then
    expect(result.status).toBe(1)
    expect(result.stdout).toContain("=== JOB leg FAILED")
    expect(result.stdout).not.toContain("LATER-RAN")
  })

  test("#given a multi-line step whose first command fails #when the shard runs #then the step stops there as on GitHub", () => {
    // given
    const script = shardOf([{ name: "multi", body: "false\necho SAME-STEP-RAN" }])

    // when
    const result = runShard(script)

    // then
    expect(result.status).toBe(1)
    expect(result.stdout).not.toContain("SAME-STEP-RAN")
  })

  test("#given only passing steps #when the shard runs #then it exits 0 after every step", () => {
    // given
    const script = shardOf([
      { name: "one", body: "echo ONE" },
      { name: "two", body: "echo TWO | cat" },
    ])

    // when
    const result = runShard(script)

    // then
    expect(result.status).toBe(0)
    expect(result.stdout).toContain("ONE")
    expect(result.stdout).toContain("TWO")
    expect(result.stdout).not.toContain("FAILED")
  })

  test("#given a plan #when turned into whole-run arguments #then each shard decodes to its script", () => {
    // given
    const plan = planWholeRun(ciYml, options)

    // when
    const args = wholeRunArguments(plan, { sha: options.sha, repo: options.repo, timeoutMinutes: "90" })

    // then
    expect(args.slice(0, 6)).toEqual(["--repo", options.repo, "--ref", options.sha, "--timeout-minutes", "90"])
    const shardArgs = args.filter((_, index) => args[index - 1] === "--shard")
    expect(shardArgs.map((arg) => arg.split("=", 1)[0])).toEqual(Object.keys(SHARDS))
    for (const arg of shardArgs) {
      const [name] = arg.split("=", 1)
      const encoded = /^[^=]+=echo (\S+) \| base64 -d \| bash$/.exec(arg)?.[1] ?? ""
      expect(Buffer.from(encoded, "base64").toString()).toBe(plan.shards[name ?? ""])
    }
  })
})
