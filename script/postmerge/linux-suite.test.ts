/// <reference types="bun-types" />

// Architecture contract (#15542): a dev push skips every ci.yml step gated on ci-mode's linux_legs / linux_heavy, and the
// post-merge box run must run each of them instead. A gated step with no `# mirrors:` line in linux-suite.sh, or a mirror
// naming a step ci.yml no longer gates, fails here.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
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
})
