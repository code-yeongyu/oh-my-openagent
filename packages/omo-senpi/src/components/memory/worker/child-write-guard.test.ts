import { afterEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { CHILD_WRITE_GUARD_FILENAME, CHILD_WRITE_GUARD_SOURCE } from "./child-write-guard"
import { rmEfaultTolerant } from "../teardown.test-support"

type ToolCallEvent = { toolName: string; input: Record<string, unknown> | string }
type Blocked = { block: true; reason: string } | undefined
type Handler = (event: ToolCallEvent, ctx: { cwd: string }) => Blocked
type Registration = { event: string; handler: Handler; options: unknown }

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rmEfaultTolerant(root, { recursive: true, force: true })))
})

function fixture() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "child-write-guard-")))
  roots.push(root)
  const worktree = join(root, "runtime", "worktrees", "1-reflection-run-1")
  const repo = join(root, "repo")
  const runDir = join(root, "runtime", "reflection", "runs", "reflection-run-1")
  for (const dir of [join(worktree, "notes"), join(repo, "notes"), runDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(worktree, "notes", "a.md"), "worktree copy\n")
  writeFileSync(join(repo, "notes", "a.md"), "parent copy\n")
  writeFileSync(join(worktree, ".git"), "gitdir: elsewhere\n")
  return { root, worktree, repo, commitMessage: join(runDir, "commit-message.txt") }
}

let loads = 0
async function loadGuard(env: { MEMORY_DIR?: string; COMMIT_MESSAGE_PATH?: string }, dir: string) {
  const file = join(dir, CHILD_WRITE_GUARD_FILENAME)
  writeFileSync(file, CHILD_WRITE_GUARD_SOURCE)
  const saved = { MEMORY_DIR: process.env.MEMORY_DIR, COMMIT_MESSAGE_PATH: process.env.COMMIT_MESSAGE_PATH }
  const registrations: Registration[] = []
  try {
    for (const key of ["MEMORY_DIR", "COMMIT_MESSAGE_PATH"] as const) {
      if (env[key] === undefined) delete process.env[key]
      else process.env[key] = env[key]
    }
    const module = (await import(`${pathToFileURL(file).href}?load=${loads++}`)) as {
      default: (pi: { on: (event: string, handler: Handler, options?: unknown) => void }) => void
    }
    module.default({ on: (event, handler, options) => registrations.push({ event, handler, options }) })
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  return registrations
}

async function guardFor(setup: ReturnType<typeof fixture>) {
  const [registration] = await loadGuard(
    { MEMORY_DIR: setup.worktree, COMMIT_MESSAGE_PATH: setup.commitMessage },
    setup.root,
  )
  if (registration === undefined) throw new Error("the guard registered no handler")
  return (toolName: string, path: unknown) => {
    const input =
      toolName === "apply_patch" && typeof path === "string"
        ? path
        : toolName === "apply_patch" && path !== null && typeof path === "object"
          ? Object.assign({} as Record<string, unknown>, path)
          : { path, content: "x" }
    const event: ToolCallEvent = { toolName, input }
    return { result: registration.handler(event, { cwd: setup.worktree }), event }
  }
}

test("#given the child write guard #when the extension loads #then it registers one tool_call handler for edit write and apply_patch", async () => {
  // given
  const setup = fixture()

  // when
  const registrations = await loadGuard(
    { MEMORY_DIR: setup.worktree, COMMIT_MESSAGE_PATH: setup.commitMessage },
    setup.root,
  )

  // then
  expect(registrations.map((registration) => [registration.event, registration.options])).toEqual([
    ["tool_call", { tools: ["edit", "write", "apply_patch"] }],
  ])
})

test.each(["edit", "write"])(
  "#given a %s call on the parent memory repo by absolute path #when the guard checks it #then it is refused and names MEMORY_DIR (#17576)",
  async (tool) => {
    // given
    const setup = fixture()
    const call = await guardFor(setup)

    // when
    const { result } = call(tool, join(setup.repo, "notes", "a.md"))

    // then
    expect(result?.block).toBe(true)
    expect(result?.reason).toContain(setup.worktree)
    expect(readFileSync(join(setup.repo, "notes", "a.md"), "utf8")).toBe("parent copy\n")
  },
)

test("#given paths that escape MEMORY_DIR in every form the file tools accept #when the guard checks them #then each is refused", async () => {
  // given
  const setup = fixture()
  symlinkSync(join(setup.repo, "notes", "a.md"), join(setup.worktree, "notes", "link.md"))
  symlinkSync(join(setup.repo, "notes"), join(setup.worktree, "linked-dir"))
  symlinkSync(join(setup.root, "missing.md"), join(setup.worktree, "notes", "dangling.md"))
  const call = await guardFor(setup)
  const escapes = [
    join("..", "..", "..", "repo", "notes", "a.md"),
    `@${join(setup.repo, "notes", "a.md")}`,
    pathToFileURL(join(setup.repo, "notes", "a.md")).href,
    "~/notes/a.md",
    join("notes", "link.md"),
    join("linked-dir", "new.md"),
    join("notes", "dangling.md"),
    ".git",
    join(".git", "config"),
    setup.worktree,
    join(setup.root, "runtime", "worktrees", "2-reflection-run-2", "notes", "a.md"),
    "",
    42,
  ]

  // when
  const refused = escapes.map((path) => call("write", path).result?.block === true)

  // then
  expect(refused).toEqual(escapes.map(() => true))
})

test("#given writes inside MEMORY_DIR and to COMMIT_MESSAGE_PATH #when the guard checks them #then they run on the exact absolute path that was checked", async () => {
  // given
  const setup = fixture()
  const call = await guardFor(setup)
  const allowed: [unknown, string][] = [
    [join("notes", "a.md"), join(setup.worktree, "notes", "a.md")],
    [`@${join("notes", "a.md")}`, join(setup.worktree, "notes", "a.md")],
    [join(setup.worktree, "skills", "new-skill", "SKILL.md"), join(setup.worktree, "skills", "new-skill", "SKILL.md")],
    [join("people", "..", "notes", "b.md"), join(setup.worktree, "notes", "b.md")],
    [setup.commitMessage, setup.commitMessage],
  ]

  // when
  const checked = allowed.map(([path]) => {
    const { result, event } = call("edit", path)
    return [result, typeof event.input === "string" ? event.input : event.input.path]
  })

  // then
  expect(checked).toEqual(allowed.map(([, absolute]) => [undefined, absolute]))
})

test("#given an apply_patch call with every supported file header inside MEMORY_DIR #when the guard checks it #then it is allowed for string and object inputs", async () => {
  // given
  const setup = fixture()
  const call = await guardFor(setup)
  const patch = [
    "cat <<'EOF'",
    "*** Begin Patch",
    `*** Add File: ${join("notes", "added.md")}`,
    "+added",
    `*** Update File: ${join("notes", "a.md")}`,
    "*** Move to: notes/moved.md",
    "@@",
    "-worktree copy",
    "+moved",
    `*** Delete File: ${join("notes", "a.md")}`,
    "*** End Patch",
    "EOF",
  ].join("\r\n")
  const commitPatch = `*** Begin Patch\n*** Update File: ${setup.commitMessage}\n@@\n+old\n+new\n*** End Patch`

  // when
  const stringResult = call("apply_patch", patch).result
  const objectResult = call("apply_patch", { input: patch }).result
  const commitResult = call("apply_patch", { input: commitPatch }).result

  // then
  expect(stringResult).toBeUndefined()
  expect(objectResult).toBeUndefined()
  expect(commitResult).toBeUndefined()
})

test("#given patch context contains header-like text #when the guard checks it #then only real headers are validated", async () => {
  // given
  const setup = fixture()
  const call = await guardFor(setup)
  const patch = [
    "*** Begin Patch",
    "*** Update File: notes/a.md",
    "@@",
    " *** Add File: /outside/context.md",
    " *** Move to: /outside/move.md",
    "+content",
    "*** End Patch",
  ].join("\n")

  // when
  const result = call("apply_patch", { input: patch }).result

  // then
  expect(result).toBeUndefined()
})

test("#given an apply_patch call with a path outside MEMORY_DIR in any file header #when the guard checks it #then it is refused and names MEMORY_DIR", async () => {
  // given
  const setup = fixture()
  const call = await guardFor(setup)
  const outside = join(setup.repo, "notes", "outside.md")
  const patches = [
    `*** Begin Patch\n*** Add File: ${outside}\n+outside\n*** End Patch`,
    `*** Begin Patch\n*** Update File: notes/a.md\n*** Move to: ${outside}\n@@\n-worktree copy\n+outside\n*** End Patch`,
    `*** Begin Patch\n*** Delete File: ${outside}\n*** End Patch`,
  ]

  // when
  const results = patches.map((input) => call("apply_patch", { input }).result)

  // then
  expect(results.every((result) => result?.block === true)).toBe(true)
  expect(results.every((result) => result?.reason.includes("MEMORY_DIR"))).toBe(true)
})

test("#given an apply_patch delete for COMMIT_MESSAGE_PATH #when the guard checks it #then it is refused", async () => {
  // given
  const setup = fixture()
  const call = await guardFor(setup)
  const patch = `*** Begin Patch\n*** Delete File: ${setup.commitMessage}\n*** End Patch`

  // when
  const result = call("apply_patch", { input: patch }).result

  // then
  expect(result?.block).toBe(true)
  expect(result?.reason).toContain("MEMORY_DIR")
  expect(result?.reason).toContain("COMMIT_MESSAGE_PATH")
})

test("#given an apply_patch call with no parseable file paths #when the guard checks it #then it is refused fail closed", async () => {
  // given
  const setup = fixture()
  const call = await guardFor(setup)

  // when
  const result = call("apply_patch", { input: "*** Begin Patch\n*** End Patch" }).result

  // then
  expect(result?.block).toBe(true)
  expect(result?.reason).toContain("MEMORY_DIR")
})

test("#given COMMIT_MESSAGE_PATH is an empty string #when the child targets the process cwd #then the guard refuses it", async () => {
  // given
  const setup = fixture()
  const [registration] = await loadGuard({ MEMORY_DIR: process.cwd(), COMMIT_MESSAGE_PATH: "" }, setup.root)
  if (registration === undefined) throw new Error("the guard registered no handler")

  // when
  const result = registration.handler(
    { toolName: "write", input: { path: process.cwd(), content: "x" } },
    { cwd: setup.worktree },
  )

  // then
  expect(result?.block).toBe(true)
})

test("#given a child without MEMORY_DIR #when it writes anywhere #then the guard refuses (fail closed)", async () => {
  // given
  const setup = fixture()
  const [registration] = await loadGuard({ COMMIT_MESSAGE_PATH: setup.commitMessage }, setup.root)
  if (registration === undefined) throw new Error("the guard registered no handler")

  // when
  const result = registration.handler(
    { toolName: "write", input: { path: "notes/a.md", content: "x" } },
    { cwd: setup.worktree },
  )

  // then
  expect(result?.block).toBe(true)
})
