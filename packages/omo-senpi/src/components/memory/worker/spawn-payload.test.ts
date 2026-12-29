import { afterEach, expect, test } from "bun:test"
import { existsSync, realpathSync, symlinkSync } from "node:fs"
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { GitMemoryRepo, createReflectionWorktree, discardReflectionWorktree } from "@oh-my-opencode/memory-core"
import { CHILD_CONFINEMENT_LOADED_FILENAME } from "./child-write-confinement"
import { prepareReflectionSpawn } from "./spawn-payload"
import type { PrepareReflectionSpawnInput } from "./spawn-types"
import { rmEfaultTolerant } from "../teardown.test-support"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rmEfaultTolerant(root, { recursive: true, force: true })))
})

async function payload(dream: boolean, options: { readonly loadExtensions?: true; readonly keepWorktree?: true } = {}) {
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
    const input: PrepareReflectionSpawnInput = {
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
      ...(options.loadExtensions === true ? { loadExtensions: true } : {}),
    }
    const prepared = await prepareReflectionSpawn(input)
    return { prepared, parentRepo: repo.dir, prepareAgain: () => prepareReflectionSpawn(input) }
  } finally {
    if (options.keepWorktree !== true) {
      await discardReflectionWorktree(repo, worktree.dir, worktree.branch)
    }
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
    expect(tools?.split(",").sort()).toEqual([
      "delete_file",
      "edit",
      "find",
      "grep",
      "ls",
      "read",
      "revert_file",
      "write",
    ])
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

test("#given a reflection or dream run #when it starts #then its task text names every input, and the child may read each one", async () => {
  for (const dream of [false, true]) {
    const { prepared } = await payload(dream)
    const task = await readFile(prepared.paths.prompt, "utf8")
    const inputs = Object.entries(prepared.env).filter(([name]) =>
      /^(TRANSCRIPT|COMMIT_MESSAGE|SYSTEM_TOKENS|SKILLS_USAGE|MEMORY_USAGE|DREAM_STATE|DREAM_POLICY|AUDIT)_PATH$/.test(
        name,
      ),
    )
    expect(inputs).toHaveLength(dream ? 8 : 3)
    for (const [name, path] of inputs) expect(task).toContain(`\n${name}=${path}\n`)
    expect(task).toContain(`\nSYSTEM_TOKEN_TARGET=${prepared.env.SYSTEM_TOKEN_TARGET}\n`)

    const reads = inputs.map(([, path]) => ({
      operation: "read",
      canonicalPath: realpathOf(path ?? ""),
      toolName: "read",
    }))
    const { answers } = await probeConfinement(prepared, "policy", reads)
    expect(answers).toEqual(reads.map(() => ({ allow: true })))
  }
})

test.skipIf(process.platform === "win32")(
  "#given a second path to the run's folder #when the child reads an input by it #then it is the same file and allowed",
  async () => {
    const { prepared } = await payload(false)
    const alias = `${prepared.paths.sessionDir}-alias`
    symlinkSync(prepared.paths.sessionDir, alias)

    const { answers } = await probeConfinement(prepared, "policy", [
      { operation: "read", canonicalPath: join(alias, basename(prepared.paths.transcript)), toolName: "read" },
      { operation: "read", canonicalPath: join(alias, basename(prepared.paths.persona)), toolName: "read" },
    ])

    expect(answers.map((answer) => (answer as { allow: boolean }).allow)).toEqual([true, false])
  },
)

test("#given a run directory an earlier attempt used #when the next attempt is prepared #then the proof of the earlier guard is gone", async () => {
  const { prepared, prepareAgain } = await payload(false, { keepWorktree: true })
  const proof = join(prepared.paths.sessionDir, CHILD_CONFINEMENT_LOADED_FILENAME)
  await writeFile(proof, "")

  await prepareAgain()

  expect(existsSync(proof)).toBe(false)
})

const realpathOf = (path: string) => join(realpathSync.native(dirname(path)), basename(path))

test("#given a senpi whose walks ask no policy per entry #when the child uses its tools #then single files are readable and walks are refused", async () => {
  const { prepared } = await payload(false)

  const { answers } = await probeConfinement(
    prepared,
    "unfiltered",
    ["read", "grep", "find", "ls"].map((toolName) => ({ mode: "tool_call", toolName, input: { path: "." } })),
  )

  expect(answers.map((answer) => (answer as { block?: boolean } | null)?.block ?? false)).toEqual([
    false,
    true,
    true,
    true,
  ])
})

const PROBE_BOUND_MS = 15_000
const PROBE_SCRIPT = `
const [extensionPath, host, requestsJson] = process.argv.slice(1)
const requests = JSON.parse(requestsJson)
const policies = []
const handlers = []
const pi = {
  registerTool() {},
  on(event, handler) {
    if (event === "tool_call") handlers.push(handler)
  },
  ...(host !== "legacy"
    ? {
        registerFilesystemPolicy(policy) {
          policies.push(policy)
          return host === "unfiltered" ? { applied: true } : { applied: true, entryPruning: true }
        },
        getAllTools: () =>
          ["read", "grep", "find", "ls"].map((name) => ({ name, sourceInfo: { source: "builtin", path: "builtin:" + name } })),
      }
    : {}),
}
const confine = (await import(extensionPath)).default
confine(pi)
const answers = []
for (const request of requests) {
  if (request.mode === "tool_call") {
    answers.push(handlers[0]?.({ toolName: request.toolName, input: request.input }, { cwd: request.cwd }) ?? null)
  } else if (host === "policy") {
    answers.push(await policies[0]?.check(request))
  } else {
    answers.push(handlers[0]?.({ toolName: request.toolName, input: { path: request.canonicalPath } }, { cwd: request.cwd }) ?? null)
  }
}
process.stdout.write(JSON.stringify({ policies: policies.length, handlers: handlers.length, answers }) + "\\n")
`

async function probeConfinement(
  prepared: Awaited<ReturnType<typeof payload>>["prepared"],
  host: "policy" | "legacy" | "unfiltered",
  requests: readonly Record<string, unknown>[],
) {
  const extension = prepared.args[prepared.args.indexOf("--extension") + 1]
  if (extension === undefined || !prepared.args.includes("--extension")) throw new Error("no --extension for the child")
  const child = Bun.spawn([process.execPath, "-e", PROBE_SCRIPT, extension, host, JSON.stringify(requests)], {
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

test("#given a reflection or dream child #when it writes by absolute path #then only its own worktree and commit message are writable, and the parent repository is out of reach (#17576)", async () => {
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
    expect(result.handlers).toBe(1)
    expect(result.answers.map((answer) => (answer as { allow: boolean }).allow)).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
    ])
    expect((result.answers[3] as { reason: string }).reason).toContain(`MEMORY_DIR=${worktree}`)
  }
})

test("#given a senpi without the filesystem policy API #when the reflection child edits or writes #then every file access is blocked", async () => {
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
    true,
  ])
})

test("#given loadExtensions enabled #when the child runs apply_patch #then valid worktree patches pass and parser-differential escapes are refused (#17576)", async () => {
  // given
  const { prepared, parentRepo } = await payload(false, { loadExtensions: true, keepWorktree: true })
  const worktree = prepared.env.MEMORY_DIR
  const commitMessage = prepared.env.COMMIT_MESSAGE_PATH
  if (worktree === undefined || commitMessage === undefined) throw new Error("child env lacks its paths")
  symlinkSync(join(parentRepo, "system", "persona.md"), join(worktree, "escape-link.md"))
  const outside = join(parentRepo, "system", "persona.md")
  const callPatch = (input: unknown) => ({ mode: "tool_call", toolName: "apply_patch", input, cwd: worktree })

  const validHeredoc = [
    "cat <<'EOF'",
    "*** Begin Patch",
    "*** Add File: notes/added.md",
    "+added",
    "*** Update File: reference/only-worktree.md",
    "*** Move to: reference/moved.md",
    "@@",
    " *** Add File: /outside/context-only.md",
    "-old",
    "+new",
    "*** Delete File: reference/moved.md",
    "*** End Patch",
    "EOF",
  ].join("\r\n")
  const validCommitUpdate = `*** Begin Patch\n*** Update File: ${commitMessage}\n@@\n-old\n+new\n*** End Patch`
  const indentedHeaderBypass = [
    "*** Begin Patch",
    "*** Add File: notes/ok.md",
    "+ok",
    `   *** Add File: ${outside}`,
    "+pwned",
    "*** End Patch",
  ].join("\n")
  const trailingSpaceGit = "*** Begin Patch\n*** Update File: .git \n@@\n-a\n+b\n*** End Patch"
  const trailingSpaceMoveGit =
    "*** Begin Patch\n*** Update File: notes/a.md\n*** Move to: .git \n@@\n-a\n+b\n*** End Patch"
  const trailingSpaceSymlink = "*** Begin Patch\n*** Update File: escape-link.md \n@@\n-a\n+b\n*** End Patch"
  const deleteCommit = `*** Begin Patch\n*** Delete File: ${commitMessage}\n*** End Patch`
  const moveCommit = `*** Begin Patch\n*** Update File: ${commitMessage}\n*** Move to: notes/moved-commit.md\n@@\n-a\n+b\n*** End Patch`
  const emptyPatch = "*** Begin Patch\n*** End Patch"
  const overExisting = "*** Begin Patch\n*** Add File: system/persona.md\n+short\n*** End Patch"
  const moveOverExisting =
    "*** Begin Patch\n*** Update File: notes/a.md\n*** Move to: system/persona.md\n@@\n-a\n+b\n*** End Patch"
  const deleteFacts = "*** Begin Patch\n*** Delete File: notes/facts/2026-12.md\n*** End Patch"

  // when
  const result = await probeConfinement(prepared, "policy", [
    callPatch(validHeredoc),
    callPatch({ input: validHeredoc }),
    callPatch({ input: validCommitUpdate }),
    callPatch({ input: indentedHeaderBypass }),
    callPatch({ input: trailingSpaceGit }),
    callPatch({ input: trailingSpaceMoveGit }),
    callPatch({ input: trailingSpaceSymlink }),
    callPatch({ input: deleteCommit }),
    callPatch({ input: moveCommit }),
    callPatch({ input: emptyPatch }),
    callPatch({ input: overExisting }),
    callPatch({ input: moveOverExisting }),
    callPatch({ input: deleteFacts }),
  ])

  // then
  expect(prepared.args).not.toContain("--no-extensions")
  expect(prepared.args).toContain("--extension")
  expect(result.answers.map((answer) => (answer as { block?: boolean } | null)?.block ?? false)).toEqual([
    false,
    false,
    false,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
    true,
  ])
})
