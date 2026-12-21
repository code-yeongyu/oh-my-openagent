import { afterEach, expect, test } from "bun:test"
import { existsSync, realpathSync } from "node:fs"
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { GitMemoryRepo, createReflectionWorktree, discardReflectionWorktree } from "@oh-my-opencode/memory-core"
import { prepareReflectionSpawn } from "./spawn-payload"
import { rmEfaultTolerant } from "../teardown.test-support"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rmEfaultTolerant(root, { recursive: true, force: true })))
})

async function payload(dream: boolean) {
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

const PROBE = join(import.meta.dir, "__fixtures__/write-confinement-probe.ts")
const PROBE_BOUND_MS = 15_000

async function probeConfinement(
  prepared: Awaited<ReturnType<typeof payload>>["prepared"],
  host: "policy" | "legacy",
  requests: readonly { operation: string; canonicalPath: string; toolName: string }[],
) {
  const extension = prepared.args[prepared.args.indexOf("--extension") + 1]
  if (extension === undefined || !prepared.args.includes("--extension")) throw new Error("no --extension for the child")
  const child = Bun.spawn([process.execPath, PROBE, extension, host, JSON.stringify(requests)], {
    env: {},
    stdout: "pipe",
    stderr: "pipe",
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const bound = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      child.kill("SIGKILL")
      reject(new Error(`waited ${PROBE_BOUND_MS}ms for the write confinement probe`))
    }, PROBE_BOUND_MS)
  })
  try {
    const [stdout, stderr, code] = await Promise.race([
      Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]),
      bound,
    ])
    if (code !== 0) throw new Error(`write confinement probe exited ${code}: ${stderr}`)
    return JSON.parse(stdout) as { policies: number; handlers: number; answers: unknown[] }
  } finally {
    clearTimeout(timer)
  }
}

test("#given a reflection or dream child #when it writes by absolute path #then only its own worktree and commit message are writable, never the parent repository (#17576)", async () => {
  for (const dream of [false, true]) {
    // given
    const { prepared, parentRepo } = await payload(dream)
    const worktree = prepared.env.MEMORY_DIR
    const commitMessage = prepared.env.COMMIT_MESSAGE_PATH
    if (worktree === undefined || commitMessage === undefined) throw new Error("child env lacks its paths")
    const write = (canonicalPath: string) => ({ operation: "write", canonicalPath, toolName: "edit" })

    // when
    const result = await probeConfinement(prepared, "policy", [
      write(join(worktree, "reference/seed.md")),
      write(join(worktree, "notes/new/b.md")),
      write(commitMessage),
      write(join(parentRepo, "reference/seed.md")),
      write(join(parentRepo, ".git/config")),
      write(join(worktree, ".git")),
      write(`${worktree}-sibling/note.md`),
      write(prepared.paths.transcript),
      { operation: "read", canonicalPath: join(parentRepo, "reference/seed.md"), toolName: "read" },
    ])

    // then
    expect(prepared.args).toContain("--no-extensions")
    expect(result.policies).toBe(1)
    expect(result.handlers).toBe(0)
    expect(result.answers.map((answer) => (answer as { allow: boolean }).allow)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      true,
    ])
    expect((result.answers[3] as { reason: string }).reason).toContain(`MEMORY_DIR=${worktree}`)
  }
})

test("#given a senpi without the filesystem policy API #when the reflection child edits or writes #then every write is blocked and reads pass", async () => {
  // given
  const { prepared } = await payload(false)
  const worktree = prepared.env.MEMORY_DIR ?? ""

  // when
  const result = await probeConfinement(prepared, "legacy", [
    { operation: "write", canonicalPath: join(worktree, "a.md"), toolName: "edit" },
    { operation: "write", canonicalPath: join(worktree, "a.md"), toolName: "write" },
    { operation: "read", canonicalPath: join(worktree, "a.md"), toolName: "read" },
  ])

  // then
  expect(result.handlers).toBe(1)
  expect(result.answers.map((answer) => (answer as { block?: boolean } | null)?.block ?? false)).toEqual([
    true,
    true,
    false,
  ])
})
