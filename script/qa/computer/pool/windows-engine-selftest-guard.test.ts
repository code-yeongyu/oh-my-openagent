import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const REPO_ROOT = resolve(import.meta.dir, "../../../..")
const GUARD = "script/qa/computer/pool/windows-engine-selftest-guard.sh"
const dir = mkdtempSync(join(tmpdir(), "windows-engine-selftest-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

type Check = { readonly check: string; readonly ok: boolean }

const ONE_PASS = "running 1 test\r\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out\r\n"
const NO_TEST = "running 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 9 filtered out\n"
const checks = (architecture: Check): readonly Check[] => [
  { check: "session.open", ok: true },
  architecture,
  { check: "win32 capture", ok: true },
]
const native = { check: "architecture aarch64 on aarch64", ok: true }

function grade(tests: string, results: readonly Check[], ok: boolean, expected: string) {
  const log = join(dir, "tests.log")
  const report = join(dir, "selftest.json")
  writeFileSync(log, tests)
  writeFileSync(report, `${JSON.stringify({ ok, backend: "fake", checks: results })}\r\n`)
  const run = Bun.spawnSync(["bash", GUARD, log, report, expected], { cwd: REPO_ROOT })
  return { exitCode: run.exitCode, output: run.stdout.toString() }
}

describe.skipIf(process.platform === "win32")("windows engine self-check guard", () => {
  test("accepts the native build with its test count", () => {
    const graded = grade(ONE_PASS + ONE_PASS, checks(native), true, "aarch64")
    expect(graded.exitCode).toBe(0)
    expect(graded.output).toContain("tests=2")
  })

  test("rejects a build for another processor, even one that says it passed", () => {
    const emulated = { check: "architecture x86_64 on aarch64", ok: false }
    expect(grade(ONE_PASS, checks(emulated), false, "aarch64").exitCode).not.toBe(0)
    expect(grade(ONE_PASS, checks({ ...emulated, ok: true }), true, "aarch64").exitCode).not.toBe(0)
    expect(grade(ONE_PASS, checks(native), true, "x86_64").exitCode).not.toBe(0)
  })

  test("rejects a run without a test, a failed check and a self-check that never read the desktop", () => {
    expect(grade(NO_TEST, checks(native), true, "aarch64").exitCode).not.toBe(0)
    expect(grade("", checks(native), true, "aarch64").exitCode).not.toBe(0)
    const failed = [...checks(native), { check: "win32 windows", ok: false }]
    expect(grade(ONE_PASS, failed, false, "aarch64").exitCode).not.toBe(0)
    const refused = [native, { check: "win32 capture refused without a desktop", ok: true }]
    expect(grade(ONE_PASS, refused, true, "aarch64").exitCode).not.toBe(0)
  })
})

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Expected YAML object")
  return Object.fromEntries(Object.entries(value))
}

describe("windows live legs", () => {
  const workflow = readFileSync(resolve(REPO_ROOT, ".github/workflows/computer-live-windows-lease.yml"), "utf8")
  const jobs = record(record(Bun.YAML.parse(workflow))["jobs"])

  test("every crate leg builds for the processor of its runner", () => {
    for (const name of ["engine-selftest", "input-guard", "capture", "foreground", "presence"]) {
      const job = record(jobs[name])
      expect(job["runs-on"]).toBe("${{ matrix.runner }}")
      expect(record(record(job["strategy"])["matrix"])["include"]).toMatchObject([
        { runner: "windows-latest", target: "x86_64-pc-windows-msvc" },
        { runner: "windows-11-arm", target: "aarch64-pc-windows-msvc" },
      ])
    }
  })
})
