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

describe("computer-engine win32 PR clippy (#17559)", () => {
  test("triggers on crates/omo-computer-backend-win32/** PRs and runs cross-target Windows clippy on ubuntu-22.04", () => {
    const raw = readFileSync(resolve(REPO_ROOT, ".github/workflows/computer-engine.yml"), "utf8")
    const doc = asRecord(Bun.YAML.parse(raw))

    const on = asRecord(doc["on"])
    const pr = asRecord(on["pull_request"])
    expect(asStringArray(pr["paths"])).toContain("crates/omo-computer-*/**")

    const jobs = asRecord(doc["jobs"])
    const nativeContract = asRecord(jobs["native-contract"])
    const steps = Array.isArray(nativeContract["steps"]) ? nativeContract["steps"].map(asRecord) : []
    const winStep = steps.find(
      (step) =>
        typeof step["run"] === "string" &&
        step["run"].includes(
          "cargo clippy -p omo-computer-backend-win32 --all-targets --target x86_64-pc-windows-msvc --locked -- -D warnings",
        ),
    )
    expect(winStep).toBeDefined()
    expect(String(winStep?.["run"])).toContain(
      "cargo clippy -p omo-computer-engine --all-targets --target x86_64-pc-windows-msvc --locked -- -D warnings",
    )
    expect(winStep?.["if"]).toBe("matrix.os == 'ubuntu-22.04'")
    expect(String(winStep?.["run"])).toContain("rustup target add x86_64-pc-windows-msvc")
  })
})
