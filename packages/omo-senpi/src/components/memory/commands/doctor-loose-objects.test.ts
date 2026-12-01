import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { GitMemoryRepo } from "@oh-my-opencode/memory-core"

import { checkEmptyLooseObjects } from "./doctor-loose-objects"

setDefaultTimeout(30_000)

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function memoryRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "doctor-loose-objects-"))
  roots.push(root)
  const dir = join(root, "repo")
  await new GitMemoryRepo({ dir, agentId: "agent-test" }).init({
    seedFiles: [{ relativePath: "system/base.md", content: "---\ndescription: Base\n---\nbase\n" }],
  })
  return dir
}

describe("checkEmptyLooseObjects (#15918)", () => {
  test("#given a memory repo without empty loose objects #then the check is ok", async () => {
    const repo = await memoryRepo()
    expect(await checkEmptyLooseObjects(repo)).toMatchObject({ name: "loose-objects", level: "ok" })
  })

  test("#given a memory repo with a 0-byte loose object #then the check warns, names it, suggests a repair and deletes nothing", async () => {
    // given
    const repo = await memoryRepo()
    const objectDir = join(repo, ".git", "objects", "ab")
    await mkdir(objectDir, { recursive: true })
    const empty = join(objectDir, "cdef0123456789abcdef0123456789abcdef01")
    await writeFile(empty, "")

    // when
    const check = await checkEmptyLooseObjects(repo)

    // then
    expect(check.name).toBe("loose-objects")
    expect(check.level).toBe("warn")
    expect(check.detail).toContain("abcdef0123456789abcdef0123456789abcdef01")
    expect(check.detail).toContain("git fsck")
    expect(existsSync(empty)).toBe(true)
  })
})
