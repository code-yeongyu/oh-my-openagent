import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { COMMIT_MSG_HOOK_SCRIPT } from "./hooks-commit-msg"
import { PRE_COMMIT_HOOK_SCRIPT } from "./hooks-scripts"
import { createRepo, removeTempDirs, run, tempDir, writeFiles } from "./hooks.test-support"

afterEach(removeTempDirs)

if (process.platform === "win32") setDefaultTimeout(30_000)

function assertHonestRefusal(
  result: { readonly code: number; readonly stdout: string; readonly stderr: string },
  hookPrefix: string,
): void {
  const combined = `${result.stdout}\n${result.stderr}`
  expect(result.code).not.toBe(0)
  expect(combined).toContain(hookPrefix)
  expect(combined).toContain("refusing commit")
  expect(combined).not.toContain("usage: git diff")
  expect(combined).not.toContain("unknown option")
}

describe("memory hooks fail closed when git diff --cached cannot run (#17638)", () => {
  it("#given pre-commit runs outside a git repository #when invoked #then it refuses with an honest message instead of passing silently or printing git usage", async () => {
    // given
    const nonRepo = await tempDir("memory-hook-no-repo-")
    await writeFiles(nonRepo, { "pre-commit": PRE_COMMIT_HOOK_SCRIPT })

    // when
    const result = await run(["sh", join(nonRepo, "pre-commit")], nonRepo)

    // then
    assertHonestRefusal(result, "memory pre-commit:")
  })

  it("#given pre-commit runs after its repository .git directory is removed #when invoked #then it refuses with an honest message instead of passing silently or printing git usage", async () => {
    // given
    const repo = await createRepo()
    const holder = await tempDir("memory-hook-script-")
    await writeFiles(holder, { "pre-commit": PRE_COMMIT_HOOK_SCRIPT })
    await rm(join(repo, ".git"), { recursive: true, force: true })

    // when
    const result = await run(["sh", join(holder, "pre-commit")], repo)

    // then
    assertHonestRefusal(result, "memory pre-commit:")
  })

  it("#given pre-commit runs inside a git repository whose index is unreadable #when invoked #then it refuses with an honest message instead of passing silently", async () => {
    // given
    const repo = await createRepo()
    const badIndex = join(repo, "corrupt-index")
    await writeFiles(repo, { "corrupt-index": "not a valid git index" })

    // when
    const result = await run(["sh", join(repo, ".git", "hooks", "pre-commit")], repo, {
      GIT_INDEX_FILE: badIndex,
    })

    // then
    assertHonestRefusal(result, "memory pre-commit:")
  })

  it("#given commit-msg runs outside a git repository without the memory-tool trailer #when invoked #then it refuses with an honest message instead of passing silently or printing git usage", async () => {
    // given
    const nonRepo = await tempDir("memory-commit-msg-no-repo-")
    await writeFiles(nonRepo, {
      "commit-msg": COMMIT_MSG_HOOK_SCRIPT,
      "COMMIT_EDITMSG": "manual edit\n",
    })

    // when
    const result = await run(["sh", join(nonRepo, "commit-msg"), join(nonRepo, "COMMIT_EDITMSG")], nonRepo)

    // then
    assertHonestRefusal(result, "memory commit-msg:")
  })
})
