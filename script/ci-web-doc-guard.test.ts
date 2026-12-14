/// <reference types="bun-types" />

// #16739: the guard is what keeps the web-only selection complete. A changed root test that reads docs/** or
// packages/web/** without being selected must fail the pull request, by name; a changed test that reads neither, or one
// the selection already runs, must not; and the guard must leave the checkout as it found it.
import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { removeTreeSync } from "../test-support/remove-tree"

const guard = new URL("./ci-web-doc-guard.ts", import.meta.url).pathname
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) removeTreeSync(root)
})

function put(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

function git(root: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`)
  return result.stdout.trim()
}

// A repository whose base commit has docs, a web package and a helper that reads docs/guide.md without naming the path;
// the head commit adds three tests: one reading through the helper, one reading nothing, one naming docs/guide.md.
function repositoryWithChangedTests(): { root: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), "web-doc-guard-"))
  roots.push(root)
  git(root, "init", "-q")
  git(root, "config", "user.email", "guard@example.invalid")
  git(root, "config", "user.name", "guard")
  put(root, "bunfig.toml", '[test]\npathIgnorePatterns = ["packages/web/**"]\n')
  put(root, "docs/guide.md", "hello\n")
  put(root, "packages/web/package.json", '{ "name": "web" }\n')
  put(root, "packages/web/messages/en.json", "{}\n")
  put(
    root,
    "lib/reader.ts",
    'const tree = ["do", "cs"].join("")\nexport const guide = () => Bun.file(`${tree}/guide.md`).text()\n',
  )
  put(root, "t/old.test.ts", 'import { test } from "bun:test"\ntest("old", () => {})\n')
  git(root, "add", "-A")
  git(root, "commit", "-qm", "base")
  const base = git(root, "rev-parse", "HEAD")
  const reads = (source: string) => `import { expect, test } from "bun:test"\n${source}`
  put(
    root,
    "t/indirect.test.ts",
    reads('import { guide } from "../lib/reader"\ntest("reads", async () => expect(await guide()).toBe("hello\\n"))\n'),
  )
  put(root, "t/fresh.test.ts", reads('test("reads nothing", () => expect(1).toBe(1))\n'))
  put(
    root,
    "t/literal.test.ts",
    reads('test("names it", async () => expect(await Bun.file("docs/guide.md").text()).toBe("hello\\n"))\n'),
  )
  git(root, "add", "-A")
  git(root, "commit", "-qm", "head")
  return { root, base }
}

function runGuard(root: string, mode: string, base: string, env: Record<string, string> = {}) {
  return spawnSync("bun", [guard, mode, base], { cwd: root, encoding: "utf8", env: { ...process.env, ...env } })
}

describe("#given a pull request that adds root tests", () => {
  test("#when the guard lists candidates #then it names the changed tests the selection does not run", () => {
    const { root, base } = repositoryWithChangedTests()
    const output = join(root, "github-output")
    writeFileSync(output, "")

    const result = runGuard(root, "list", base, { GITHUB_OUTPUT: output })

    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain("t/indirect.test.ts")
    expect(result.stdout).toContain("t/fresh.test.ts")
    expect(result.stdout).not.toContain("t/literal.test.ts")
    expect(result.stdout).not.toContain("t/old.test.ts")
    expect(readFileSync(output, "utf8")).toBe("candidates=2\n")
  })

  test("#when the guard checks them #then only the test that reads docs through a helper fails it, and the tree is restored", () => {
    const { root, base } = repositoryWithChangedTests()

    const result = runGuard(root, "check", base)

    expect(result.status).toBe(1)
    const errors = result.stdout.split("\n").filter((line) => line.startsWith("::error"))
    expect(errors).toHaveLength(1)
    expect(errors[0]).toContain("t/indirect.test.ts")
    expect(existsSync(join(root, "docs/guide.md"))).toBe(true)
    expect(existsSync(join(root, "packages/web/messages/en.json"))).toBe(true)
    expect(git(root, "status", "--porcelain")).toBe("")
  })
})
