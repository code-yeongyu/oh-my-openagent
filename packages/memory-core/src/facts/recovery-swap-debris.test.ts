import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { GitMemoryRepo } from "../git"
import { buildDefaultSeedFiles } from "../seeds"
import { runMemoryTool } from "../tools/memory"
import type { MemoryToolLock } from "../tools/memory"
import { applyFactsBatch, type FactsBatch } from "./extraction"
import type { FactsApplyRecovery } from "./mutation-plan"
import { applyFactsRecovery } from "./recovery"

const AUTHOR = { agentId: "facts-swap-debris", authorName: "Facts Swap Debris" }
const NOTE = "notes/facts/2026-08.md"
const CHILD = join(import.meta.dir, "../concurrency/facts-swap-kill-child.ts")
const CHILD_EXIT_BOUND_MS = 15_000
const tempDirs: string[] = []
// A writer that SIGKILLs itself is a POSIX signal; the Windows leg has no such exit to observe.
const sigkillTest = test.skipIf(process.platform === "win32")
const lock: MemoryToolLock = async (_domain, operation) => operation()

const FIRST: FactsBatch = {
  batchId: "11111111-1111-4111-8111-111111111111",
  records: [{ scope: "project", text: "Initial August.", date: "2026-08-01" }],
}
const SECOND: FactsBatch = {
  batchId: "22222222-2222-4222-8222-222222222222",
  records: [{ scope: "project", text: "More August.", date: "2026-08-10" }],
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function porcelain(repo: GitMemoryRepo): Promise<string[]> {
  return (await repo.status()).split("\n").filter(Boolean)
}

async function movedNames(dir: string): Promise<string[]> {
  return (await readdir(join(dir, "notes/facts"))).filter((name) => name.includes(".omo-moved-"))
}

async function strandedBySigkill(variant: "forward" | "rollback") {
  const root = await mkdtemp(join(tmpdir(), "facts-swap-debris-"))
  tempDirs.push(root)
  const dir = join(root, "repo")
  const repo = new GitMemoryRepo({ dir, agentId: AUTHOR.agentId })
  await repo.init({ seedFiles: buildDefaultSeedFiles() })
  await applyFactsBatch(repo, FIRST, AUTHOR)
  const recoveryPath = join(root, "recovery.json")
  const child = Bun.spawn([process.execPath, CHILD, dir, variant, recoveryPath, JSON.stringify(SECOND)], {
    stdout: "pipe",
    stderr: "pipe",
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      child.kill("SIGKILL")
      reject(new Error(`waited ${CHILD_EXIT_BOUND_MS}ms for the ${variant} writer to SIGKILL itself`))
    }, CHILD_EXIT_BOUND_MS)
  })
  try {
    await Promise.race([child.exited, bound])
  } finally {
    clearTimeout(timer)
  }
  expect(child.signalCode).toBe("SIGKILL")
  const recovery = JSON.parse(await readFile(recoveryPath, "utf8")) as FactsApplyRecovery
  return { dir, repo, recovery }
}

describe("facts recovery after a writer died inside the worktree swap (#17563)", () => {
  for (const variant of ["forward", "rollback"] as const) {
    sigkillTest(
      `#given a ${variant} swap SIGKILLed after its rename #when the stored recovery resumes #then it restores the moved file and commits the batch`,
      async () => {
        // given
        const { dir, repo, recovery } = await strandedBySigkill(variant)
        const lines = await porcelain(repo)
        expect(lines).toContain(`MD ${NOTE}`)
        expect(lines.some((line) => line.startsWith("?? notes/facts/.2026-08.md.omo-moved-"))).toBe(true)
        const planned = recovery.paths.find((entry) => entry.path === NOTE)
        if (planned?.post.index === null || planned === undefined) throw new Error("expected a planned August write")

        // when
        const result = await applyFactsRecovery(repo, recovery, SECOND.records.length, AUTHOR)

        // then
        expect(result.outcome).toBe("committed")
        expect((await repo.show("HEAD", NOTE)).length).toBeGreaterThan(0)
        expect((await porcelain(repo)).length).toBe(0)
        expect(await movedNames(dir)).toEqual([])
        const headBlob = (await repo.lsTreeBlobs("HEAD")).find((entry) => entry.path === NOTE)?.oid
        expect(headBlob).toBe(planned.post.index.oid)
      },
    )
  }

  sigkillTest(
    "#given a rollback swap SIGKILLed after its rename #when the memory tool writes first #then the moved file is restored and only the staged facts write is reported",
    async () => {
      // given
      const { dir, repo } = await strandedBySigkill("rollback")
      const dirtyBefore = await porcelain(repo)

      // when
      const failure = await runMemoryTool({
        repo,
        lock,
        params: {
          command: "create",
          reason: "probe",
          file_path: "notes/probe.md",
          description: "Probe",
          author: AUTHOR,
        },
      }).catch((error: unknown) => error)

      // then
      expect(dirtyBefore).toHaveLength(2)
      expect(failure).toBeInstanceOf(Error)
      expect((failure as Error).message).toContain(`M  ${NOTE}`)
      expect((failure as Error).message).not.toContain(".omo-moved-")
      expect(await movedNames(dir)).toEqual([])
      expect(await porcelain(repo)).toEqual([`M  ${NOTE}`])
    },
  )
})
