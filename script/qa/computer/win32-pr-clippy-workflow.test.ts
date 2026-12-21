import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const REPO_ROOT = resolve(import.meta.dir, "../../..")

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected YAML object")
  }
  return Object.fromEntries(Object.entries(value))
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new Error("Expected string array")
  }
  return value
}

describe("computer-win32-pr-clippy workflow (#17559)", () => {
  test("triggers on pull requests touching crates/omo-computer-backend-win32/** and runs Windows clippy with -D warnings", () => {
    const raw = readFileSync(resolve(REPO_ROOT, ".github/workflows/computer-win32-pr-clippy.yml"), "utf8")
    const doc = asRecord(Bun.YAML.parse(raw))

    const on = asRecord(doc["on"])
    const pr = asRecord(on["pull_request"])
    expect(asStringArray(pr["branches"])).toEqual(["master", "dev"])
    const paths = asStringArray(pr["paths"])
    expect(paths).toContain("crates/omo-computer-backend-win32/**")
    expect(paths).toContain(".github/workflows/computer-win32-pr-clippy.yml")

    const jobs = asRecord(doc["jobs"])
    const clippyJob = asRecord(jobs["clippy"])
    expect(clippyJob["runs-on"]).toBe("windows-latest")
    expect(typeof clippyJob["timeout-minutes"]).toBe("number")
    expect(Number(clippyJob["timeout-minutes"])).toBeGreaterThan(0)

    const steps = Array.isArray(clippyJob["steps"]) ? clippyJob["steps"] : []
    const runCommands = steps
      .map((step) => {
        const record = asRecord(step)
        return typeof record["run"] === "string" ? record["run"] : ""
      })
      .join("\n")
    expect(runCommands).toContain("cargo clippy -p omo-computer-backend-win32 --all-targets --locked -- -D warnings")
    expect(runCommands).toContain("cargo test -p omo-computer-backend-win32 --locked")
  })
})
