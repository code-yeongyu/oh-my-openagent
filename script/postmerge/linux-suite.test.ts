/// <reference types="bun-types" />

// Architecture contract (#15542): a dev push skips every ci.yml step gated on ci-mode's linux_legs / linux_heavy, and the
// post-merge box run must run each of them instead. A gated step with no `# mirrors:` line in linux-suite.sh, or a mirror
// naming a step ci.yml no longer gates, fails here.
import { describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { load } from "js-yaml"

const workflow: unknown = load(readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8"))
const runner = readFileSync(new URL("./linux-suite.sh", import.meta.url), "utf8")

const notMirrored = new Map([
  ["Write job summary", "renders GitHub's job summary"],
  [
    "Check that this leg ran its tests",
    "guards GitHub's skipped-step semantics; the runner records every step's exit code",
  ],
  ["Copy the timing snapshot for this shard", "shard bookkeeping; the runner runs each suite unsharded"],
  ["Verify root shard coverage", "shard bookkeeping; the runner runs each suite unsharded"],
  ["Verify Senpi shard coverage", "shard bookkeeping; the runner runs each suite unsharded"],
])

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
const mentionsLinuxGate = (value: unknown) => typeof value === "string" && /linux_(legs|heavy)/.test(value)

// linux-suite.sh is the Linux-only InstaBox box runner and never runs on Windows; spawning it needs bash and a POSIX PATH.
const posixBashTest = test.skipIf(process.platform === "win32")

function gatedSteps(): string[] {
  if (!isRecord(workflow) || !isRecord(workflow["jobs"])) throw new Error("ci.yml has no jobs")
  const gated: string[] = []
  for (const [job, definition] of Object.entries(workflow["jobs"])) {
    if (!isRecord(definition) || !Array.isArray(definition["steps"])) continue
    const jobGated = mentionsLinuxGate(definition["if"])
    for (const step of definition["steps"]) {
      if (!isRecord(step) || typeof step["run"] !== "string" || typeof step["name"] !== "string") continue
      const stepIf = step["if"]
      const gatedHere = mentionsLinuxGate(stepIf) || (jobGated && !/run_heavy/.test(String(stepIf ?? "")))
      if (gatedHere && !notMirrored.has(step["name"])) gated.push(`${job} / ${step["name"]}`)
    }
  }
  return [...new Set(gated)].sort()
}

describe("dev-postmerge/linux runner", () => {
  test("#given ci.yml's Linux-gated steps #when compared with the runner #then every one is mirrored and no mirror is stale", () => {
    const mirrored = [...runner.matchAll(/^# mirrors: (.+)$/gm)].map((match) => match[1] ?? "")
    expect(gatedSteps().length).toBeGreaterThan(20)
    expect([...new Set(mirrored)].sort()).toEqual(gatedSteps())
  })

  // Merge-basis contract: a box run records USERNS_OK (or its refusal) and the node version, and a box without node 24
  // stops the run loudly before any suite step instead of reporting results ci.yml would not reproduce.
  posixBashTest(
    "#given a box with node 22 and no user namespaces #when the runner starts #then it records both and stops failed before installing",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "pm-box-"))
      try {
        const bin = join(dir, "bin")
        mkdirSync(bin)
        writeFileSync(join(bin, "node"), "#!/bin/sh\necho v22.23.3\n")
        writeFileSync(join(bin, "unshare"), "#!/bin/sh\nexit 1\n")
        writeFileSync(join(bin, "bun"), "#!/bin/sh\necho bun must not run >&2\nexit 1\n")
        for (const tool of ["node", "unshare", "bun"]) chmodSync(join(bin, tool), 0o755)
        const out = join(dir, "out")
        const run = Bun.spawn(["bash", new URL("./linux-suite.sh", import.meta.url).pathname, out, "1/1"], {
          cwd: new URL("../..", import.meta.url).pathname,
          env: { PATH: `${bin}:/usr/bin:/bin`, POSTMERGE_SCRATCH_ROOT: dir },
          stdout: "ignore",
          stderr: "ignore",
        })
        expect(await run.exited).toBe(0)
        const steps = readFileSync(join(out, "steps"), "utf8").trim().split("\n")
        expect(steps[0]).toMatch(/^box environment rc=1 secs=\d+$/)
        expect(steps.slice(1)).toEqual([expect.stringMatching(/^DONE head=[0-9a-f]{40} part=1\/1 failed=1$/)])
        const log = readFileSync(join(out, "logs", "box_environment.log"), "utf8")
        expect(log).toContain("USERNS_REFUSED")
        expect(log).toContain("node v22.23.3")
        expect(log).toMatch(/^origin\/dev \S+ merge-base \S*$/m)
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    },
  )
})
