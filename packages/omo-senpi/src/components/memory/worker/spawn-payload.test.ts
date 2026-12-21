import { afterEach, expect, test } from "bun:test"
import { existsSync, realpathSync } from "node:fs"
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitMemoryRepo, createReflectionWorktree, discardReflectionWorktree } from "@oh-my-opencode/memory-core"
import { CHILD_WRITE_GUARD_FILENAME, CHILD_WRITE_GUARD_SOURCE } from "./child-write-guard"
import { prepareReflectionSpawn } from "./spawn-payload"
import { rmEfaultTolerant } from "../teardown.test-support"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rmEfaultTolerant(root, { recursive: true, force: true })))
})

async function payload(dream: boolean, options: { readonly loadExtensions?: true } = {}) {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "memory-audit-payload-")))
  roots.push(root)
  const repo = new GitMemoryRepo({ dir: join(root, "repo"), agentId: "audit-fixture" })
  await repo.init({
    seedFiles: [{ relativePath: "system/persona.md", content: "---\ndescription: Persona\n---\nFixture persona.\n" }],
  })
  const worktree = await createReflectionWorktree(repo, "audit-fixture", join(root, "worktrees"))
  await mkdir(join(worktree.dir, "reference"))
  await writeFile(
    join(worktree.dir, "reference/only-worktree.md"),
    "---\ndescription: Legacy target\n---\n[[notes/token=abc123456.md]]\n",
  )
  try {
    const prepared = await prepareReflectionSpawn({
      run: {
        runId: dream ? "dream-audit" : "reflection-audit",
        request: dream
          ? { trigger: "dream", origin: "manual", conversationIds: [], snapshots: [] }
          : { trigger: "manual", conversationIds: [], snapshots: [] },
      },
      worktree,
      reflectionSessionsDir: join(root, "sessions"),
      category: "quick",
      model: "fixture/model",
      env: {},
      mergePolicy: "auto",
      skillsUsageSource: join(root, "skills.json"),
      memoryUsageSource: join(root, "usage.json"),
      dreamStateSource: join(root, "dream.json"),
      peoplePolicy: { enabled: false, max_entries: 40, max_entry_chars: 200 },
      systemTokenBudget: 30000,
      systemTokenTarget: 24000,
      ...options,
    })
    return { prepared, parentRepo: repo.dir }
  } finally {
    await discardReflectionWorktree(repo, worktree.dir, worktree.branch)
  }
}

test("#given a worktree-only legacy target #when dream starts #then its audit is redacted", async () => {
  const { prepared, parentRepo } = await payload(true)
  const path = prepared.env.AUDIT_PATH
  if (!path) throw new Error("dream audit input missing")
  const text = await readFile(path, "utf8")
  const audit = JSON.parse(text)
  expect(audit.counts.link_dangling).toBe(1)
  expect(audit.issues[0].path).toBe("reference/only-worktree.md")
  expect(audit.issues[0].detail).toContain("***")
  expect(text).not.toContain("abc123456")
  expect(existsSync(join(parentRepo, "reference/only-worktree.md"))).toBe(false)
})

test("#given a reflection or dream run #when it starts #then the child gets memory file tools and no shell (#15772, #16172)", async () => {
  for (const dream of [false, true]) {
    const { prepared } = await payload(dream)
    const tools = prepared.args[prepared.args.indexOf("--tools") + 1]
    expect(tools?.split(",").sort()).toEqual(["edit", "find", "grep", "ls", "read", "write"])
  }
})

test("#given a reflection or dream run #when it starts #then the child loads the write guard that keeps its edits inside MEMORY_DIR (#17576)", async () => {
  for (const dream of [false, true]) {
    const { prepared } = await payload(dream)
    const guard = prepared.args[prepared.args.indexOf("-e") + 1]
    expect(guard).toBe(join(prepared.paths.sessionDir, CHILD_WRITE_GUARD_FILENAME))
    expect(await readFile(guard ?? "", "utf8")).toBe(CHILD_WRITE_GUARD_SOURCE)
    expect(prepared.args).toContain("--no-extensions")
    expect(prepared.env.MEMORY_DIR).toBe(prepared.paths.worktree)
    expect(prepared.env.COMMIT_MESSAGE_PATH).toBe(prepared.paths.commitMessage)
  }
})

test("#given a model only an extension-registered provider serves #when the child starts with extensions #then it still loads the write guard", async () => {
  const { prepared } = await payload(false, { loadExtensions: true })
  expect(prepared.args).not.toContain("--no-extensions")
  expect(prepared.args[prepared.args.indexOf("-e") + 1]).toBe(
    join(prepared.paths.sessionDir, CHILD_WRITE_GUARD_FILENAME),
  )
})

test("#given a reflection run #when it starts #then audit input is absent", async () => {
  const { prepared } = await payload(false)
  expect(prepared.env.AUDIT_PATH).toBeUndefined()
  expect(existsSync(join(prepared.paths.sessionDir, "audit.json"))).toBe(false)
})

test("#given a reflection run #when it starts #then it carries the system token estimate, budget and target the finalization checks (#15054)", async () => {
  const { prepared } = await payload(false)
  const path = prepared.env.SYSTEM_TOKENS_PATH
  if (!path) throw new Error("reflection system token input missing")
  const estimate = JSON.parse(await readFile(path, "utf8"))
  expect(estimate.files.map((file: { path: string }) => file.path)).toEqual(["system/persona.md"])
  expect(estimate.totalTokens).toBeGreaterThan(0)
  expect(prepared.env.SYSTEM_TOKEN_BUDGET).toBe("30000")
  expect(prepared.env.SYSTEM_TOKEN_TARGET).toBe("24000")
  expect(prepared).toMatchObject({ kind: "reflection", systemTokenBudget: 30000, systemTokenTarget: 24000 })
})
