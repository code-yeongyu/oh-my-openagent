import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

describe("fixture ownership of in-flight git work", () => {
  test("#given a test abandoned mid-git #when the next test builds its own fixture #then the abandoned child is settled by the abandoned fixture and the next fixture stays intact", () => {
    const runRoot = mkdtempSync(join(tmpdir(), "isolation-abandonment-"))
    try {
      const abandoned = join(runRoot, "abandoned.test.ts")
      // The abandoned test's repository exists before the run: a whole repo() is seven git calls, which on a win32
      // runner outlast the 300 ms bound, so the test was abandoned during setup instead of during its batch read.
      const batchRepo = join(runRoot, "batch-repo")
      const init = spawnSync("git", ["init", "-q", batchRepo], { encoding: "utf8" })
      expect(init.status, init.stderr).toBe(0)
      writeFileSync(
        abandoned,
        [
          'import { test } from "bun:test"',
          `import { git, repo } from ${JSON.stringify(join(import.meta.dir, "backends", "git-fixture"))}`,
          `import { fixture } from ${JSON.stringify(join(import.meta.dir, "test-fixture"))}`,
          "",
          "test('abandoned mid-git', async () => {",
          "  // The fixture owns this test's teardown, so it settles the git child the test leaves behind.",
          "  await fixture()",
          "  // A batch read waits on stdin forever, so this test is abandoned while the git child runs.",
          `  void git(${JSON.stringify(batchRepo)}, 'cat-file', '--batch')`,
          "  await new Promise(() => undefined)",
          "}, 300)",
          "",
          "test('next fixture', async () => {",
          "  const f = await repo()",
          "  await git(f.repoRoot, 'status', '--porcelain')",
          "})",
        ].join("\n"),
      )
      const run = spawnSync(process.execPath, ["test", "--timeout", "8000", abandoned], {
        encoding: "utf8",
        timeout: 60_000,
      })
      const output = `${run.stdout}\n${run.stderr}`
      expect(output, `exit ${run.status}`).toContain("(pass) next fixture")
      expect(output).not.toContain("(fail) next fixture")
      expect(output).not.toContain("Unhandled error")
    } finally {
      rmSync(runRoot, { recursive: true, force: true })
    }
  })
})
