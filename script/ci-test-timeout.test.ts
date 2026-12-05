import { describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const wrapper = readFileSync(join(repoRoot, ".github", "scripts", "windows-ci-telemetry.ps1"), "utf8")
const workflow = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8")
const preload = readFileSync(join(repoRoot, "test-setup.ts"), "utf8")

describe("per-file test timeout budget", () => {
  test(
    "#given a sequential multi-file run #when files rely on the preload default #then only the first file gets it, and an explicit --timeout covers both (the Bun defect this contract guards)",
    async () => {
      // Two files, each sleeping past Bun's 5000ms built-in but inside test-setup.ts's budget. Without
      // an explicit --timeout the second file must die at 5000ms; with it both must pass. This is the
      // whole reason ci.yml and the Windows wrapper pass the flag explicitly.
      const root = mkdtempSync(join(tmpdir(), "omo-timeout-budget-"))
      try {
        const dir = join(root, "probe")
        mkdirSync(dir)
        for (const name of ["a", "b"]) {
          writeFileSync(
            join(dir, `${name}.test.ts`),
            [
              'import { expect, test } from "bun:test"',
              `test("${name}: 5.5s with no explicit timeout", async () => {`,
              "  await new Promise((resolve) => setTimeout(resolve, 5500))",
              "  expect(true).toBe(true)",
              "})",
              "",
            ].join("\n"),
          )
        }
        // The parent runs in GitHub Actions, but the probe's captured output must not use Bun's
        // GitHub log-group reporter. Bun 1.4.x sends the grouped test output to stderr after the
        // initial header on CI, and Windows can return the sync capture at that split point.
        const probeEnv = { ...process.env }
        delete probeEnv.CI
        delete probeEnv.GITHUB_ACTIONS
        const run = async (...extra: string[]) => {
          const child = Bun.spawn([process.execPath, "test", ...extra, dir], {
            cwd: repoRoot,
            env: probeEnv,
            stdout: "pipe",
            stderr: "pipe",
          })
          const [stdout, stderr] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
          ])
          return `${stdout}${stderr}`
        }
        // Without the flag the second file falls back to Bun's 5000ms built-in. When Bun fixes that,
        // this half goes red and the explicit flags in ci.yml and the Windows wrapper can be revisited.
        // Each runner still executes its two files in sequence; the runners only share read-only inputs.
        const [implicit, explicit] = await Promise.all([run(), run("--timeout", "20000")])
        expect(implicit).toMatch(/timed out after 5000ms/)
        expect(explicit).toMatch(/\b2 pass\b/)
        expect(explicit).not.toMatch(/timed out after 5000ms/)
      } finally {
        rmSync(root, { recursive: true, force: true })
      }
    },
    { timeout: 60_000 },
  )

  test("#given the Windows wrapper #when it launches bun test #then it injects the 30000ms budget for every job", () => {
    expect(wrapper).toMatch(/\$WindowsTestTimeoutMs = "30000"/)
    expect(wrapper).toMatch(
      /if \(\$argument -eq "test"\) \{ \$withTimeout \+= @\("--timeout", \$WindowsTestTimeoutMs\) \}/,
    )
    expect(wrapper).toMatch(/-not \(\$TestArguments -contains "--timeout"\)/)
  })

  test("#given ci.yml #when a POSIX job runs bun test over more than one file #then the invocation carries --timeout 20000", () => {
    const sharedScripts = ["ci-root-shard-2.sh", "ci-senpi-posix.sh", "ci-senpi-pair.sh"]
      .map((file) => readFileSync(join(repoRoot, ".github", "scripts", file), "utf8"))
      .join("\n")
    const multiFileRuns = (workflow + "\n" + sharedScripts)
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^(run: )?bun (--config=\S+ )?test\b/.test(line))
      .filter((line) => !/--timeout/.test(line))
      .filter((line) => {
        const targets = line
          .replace(/^(run: )?bun (--config=\S+ )?test\b/, "")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
        const explicitFiles = targets.filter((target) => /\.test\.(ts|mjs)$/.test(target))
        // one explicit file is the first-and-only file, which the preload default does cover;
        // anything else (several files, a directory or package, or no target at all) runs more
        // than one file sequentially and needs the flag
        return !(explicitFiles.length === 1 && explicitFiles.length === targets.length)
      })
    expect(multiFileRuns).toEqual([])
  })

  test("#given test-setup.ts #when it sets the preload budget #then it matches the explicit CI budgets", () => {
    expect(preload).toMatch(/setDefaultTimeout\(process\.platform === "win32" \? 30_000 : 20_000\)/)
    expect(readFileSync(join(repoRoot, "test-support/test-deadline.ts"), "utf8")).toMatch(
      /export const DEFAULT_TEST_TIMEOUT_MS = process\.platform === "win32" \? 30_000 : 20_000/,
    )
  })
})
