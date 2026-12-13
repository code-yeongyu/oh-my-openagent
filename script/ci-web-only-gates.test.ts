/// <reference types="bun-types" />

// #16318: the root copy, format, oxlint and knip gates read packages/web, so a web-only pull request that skips them
// merges green and turns the next dev push red. This pins the CI contract between the classifier, the typecheck job
// and the root package scripts.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { load } from "js-yaml"
import { type CiMode, classifyCiMode } from "./ci-fast-path.mjs"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function readRecord(path: URL, parse: (text: string) => unknown): Record<string, unknown> {
  const parsed = parse(readFileSync(path, "utf8"))
  if (!isRecord(parsed)) throw new Error(`${path.pathname} must parse as an object`)
  return parsed
}

function stepRuns(condition: unknown, mode: CiMode): boolean {
  if (condition === undefined || condition === "always()") return true
  if (condition === "needs.ci-mode.outputs.run_heavy == 'true'") return mode.runHeavy
  throw new Error(`unmodeled typecheck step condition: ${String(condition)}`)
}

// Every command a `bun run <script>` reaches through package.json, with the reached script names.
function expandScripts(command: string, scripts: Record<string, unknown>, reached: Set<string>): string[] {
  const commands = [command]
  for (const match of command.matchAll(/\bbun run ([\w:-]+)/g)) {
    const name = match[1]
    if (name === undefined || reached.has(name)) continue
    const body = scripts[name]
    if (typeof body !== "string") throw new Error(`package.json must define script ${name}`)
    reached.add(name)
    commands.push(...expandScripts(body, scripts, reached))
  }
  return commands
}

describe("web-only pull request gates", () => {
  test("#given a packages/web-only pull request #then typecheck still runs the root copy, format, oxlint and knip gates", () => {
    const mode = classifyCiMode({
      eventName: "pull_request",
      headCommitMessage: "feat(web): legal pages",
      changedPaths: ["packages/web/lib/legal-pages.ts"],
      diffAvailable: true,
      mergeParentCount: 1,
    })
    expect(mode).toMatchObject({ webOnly: true, runHeavy: false })

    const jobs = readRecord(new URL("../.github/workflows/ci.yml", import.meta.url), load)["jobs"]
    if (!isRecord(jobs) || !isRecord(jobs["typecheck"])) throw new Error("CI must define the typecheck job")
    const typecheck = jobs["typecheck"]
    if (!Array.isArray(typecheck["steps"])) throw new Error("typecheck must define steps")
    expect(typecheck["if"]).toBeUndefined()

    const running = typecheck["steps"].filter(isRecord).filter((step) => stepRuns(step["if"], mode))
    expect(running.flatMap((step) => (typeof step["uses"] === "string" ? [step["uses"].split("@")[0]] : []))).toEqual([
      "actions/checkout",
      "actions/setup-node",
      "oven-sh/setup-bun",
      "actions/cache",
    ])
    const runs = running.map((step) => String(step["run"] ?? ""))
    expect(runs).toContain("bun install --frozen-lockfile --ignore-scripts")
    expect(runs).not.toContain("bun run typecheck")

    const scripts = readRecord(new URL("../package.json", import.meta.url), JSON.parse)["scripts"]
    if (!isRecord(scripts)) throw new Error("package.json must define scripts")
    const reached = new Set<string>()
    const commands = runs.flatMap((run) => expandScripts(run, scripts, reached))
    for (const gate of ["check:copy", "fmt:check", "knip:check"]) expect(reached).toContain(gate)
    expect(commands.some((command) => /\boxlint\b.*\bpackages\/web\b/.test(command))).toBe(true)
  })
})
