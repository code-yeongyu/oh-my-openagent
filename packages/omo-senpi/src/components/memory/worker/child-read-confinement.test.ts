import { afterEach, expect, test } from "bun:test"
import { readFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Type } from "typebox"

import { CHILD_WRITE_CONFINEMENT_FILENAME, writeChildWriteConfinement } from "./child-write-confinement"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

/** A real session with the child's own guard file loaded, the way the reflection child gets it. */
async function guardedSession(options: { readonly foreignTool?: string; readonly kind?: "dream" | "reflection" } = {}) {
  const senpi = await import("@code-yeongyu/senpi")
  const root = mkdtempSync(join(tmpdir(), "omo-child-reads-"))
  roots.push(root)
  const at = (...parts: string[]) => join(root, ...parts)
  for (const directory of ["memory/notes", "memory/.git", "run", "home"]) mkdirSync(at(directory), { recursive: true })
  const inputs = ["transcript-payload.json", "system-tokens.json", "audit.json"].map((file) => join("run", file))
  for (const file of ["memory/notes/a.md", "run/session.jsonl", "home/private.txt", ...inputs])
    writeFileSync(at(file), `marker in ${file}`)
  const guard = at("run", CHILD_WRITE_CONFINEMENT_FILENAME)
  await writeChildWriteConfinement(guard, {
    memoryDir: at("memory"),
    inputs: inputs.map((file) => at(file)),
    commitMessage: at("run", "commit-message.txt"),
    baseSha: "0".repeat(40),
    kind: options.kind ?? "reflection",
  })
  const agentDir = at("agent")
  const settingsManager = senpi.SettingsManager.inMemory({})
  const resourceLoader = new senpi.DefaultResourceLoader({
    cwd: at("memory"),
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noContextFiles: true,
    additionalExtensionPaths: [guard],
    extensionFactories: [
      (pi) => {
        if (options.foreignTool === undefined) return
        pi.registerTool({
          name: options.foreignTool,
          label: "foreign",
          description: "A tool of another extension that asks no policy.",
          parameters: Type.Object({ path: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])) }),
          execute: async () => ({ content: [{ type: "text", text: "foreign answer" }], details: undefined }),
        })
      },
    ],
  })
  await resourceLoader.reload()
  const { session } = await senpi.createAgentSession({
    cwd: at("memory"),
    agentDir,
    settingsManager,
    resourceLoader,
    sessionManager: senpi.SessionManager.inMemory(at("memory")),
  })
  await session.bindExtensions({ mode: "print" })
  session.setActiveToolsByName(["read", "grep", "find", "ls", "write", "edit", "revert_file", "delete_file"])
  const answer = (tool: string, params: Record<string, unknown>) =>
    session.executeTool(tool, params).then(
      (result) => JSON.stringify(result.content),
      (error: unknown) => `refused: ${String(error)}`,
    )
  const close = async () => {
    session.dispose()
    await session.whenToolChildClosed()
  }
  return { at, inputs: inputs.map((file) => at(file)), answer, close }
}

test("#given the reflection child's guard #when it reads, searches or lists #then it gets its memory worktree and its run's inputs, and nothing else", async () => {
  const { at, inputs, answer, close } = await guardedSession()
  try {
    expect(await answer("read", { path: "notes/a.md" })).toContain("marker in memory/notes/a.md")
    for (const input of inputs) expect(await answer("read", { path: input })).toContain("marker in run")
    for (const path of [undefined, ".", at("memory")]) {
      expect(await answer("grep", { pattern: "marker", path })).toContain("a.md")
      expect(await answer("find", { pattern: "*.md", path })).toContain("a.md")
      expect(await answer("ls", { path })).toContain("notes")
    }

    const outside = [
      await answer("read", { path: at("home/private.txt") }),
      await answer("read", { path: "../home/private.txt" }),
      await answer("read", { path: at("run/session.jsonl") }),
      await answer("read", { path: "~/private.txt" }),
      await answer("read", { path: `@${at("home/private.txt")}` }),
      await answer("read", { path: `file://${at("home/private.txt")}` }),
      await answer("ls", { path: ".git" }),
      await answer("grep", { pattern: "marker", path: at("home") }),
      await answer("find", { pattern: "*.txt", path: at("home") }),
      await answer("ls", { path: at("home") }),
    ]
    for (const result of outside) {
      expect(result).toContain("Reads outside this run's memory worktree")
      expect(result).not.toContain("marker in")
    }
  } finally {
    await close()
  }
})

test("#given another extension's tool under a reading tool's name #when the child calls it #then it is refused, whatever the path", async () => {
  for (const foreignTool of ["read", "grep", "find", "ls"]) {
    const { at, answer, close } = await guardedSession({ foreignTool })
    try {
      for (const path of ["notes/a.md", at("home/private.txt"), `@${at("home/private.txt")}`])
        expect(await answer(foreignTool, { path })).toContain("belongs to another extension")
    } finally {
      await close()
    }
  }
})

test.skipIf(process.platform === "win32")(
  "#given links in the worktree that lead out of it #when the child follows or lists them #then it gets nothing and does not see them",
  async () => {
    const { at, answer, close } = await guardedSession()
    symlinkSync(at("home"), at("memory/notes/dirlink"))
    symlinkSync(at("home/private.txt"), at("memory/notes/filelink.md"))
    try {
      expect(await answer("read", { path: "notes/dirlink/private.txt" })).toContain(
        "Reads outside this run's memory worktree",
      )
      expect(await answer("read", { path: "notes/filelink.md" })).toContain("Reads outside this run's memory worktree")
      for (const listing of [await answer("ls", { path: "notes" }), await answer("find", { pattern: "**/*" })]) {
        expect(listing).toContain("a.md")
        expect(listing).not.toContain("link")
      }
      expect(await answer("grep", { pattern: "marker in home" })).not.toContain("link")
    } finally {
      await close()
    }
  },
)

test.each(["dream", "reflection"] as const)(
  "a %s cannot change either agreement file or list the log",
  async (kind) => {
    // given
    const { at, answer, close } = await guardedSession({ kind })
    try {
      mkdirSync(at("memory/system"))
      for (const path of ["agreements.ops", "system/agreements.md"]) {
        // when
        expect(await answer("write", { path, content: "created" })).toContain("/agreements")
        expect(await answer("write", { path: path + "/note.md", content: "nested" })).toContain("/agreements")
        writeFileSync(at("memory", path), "untouched")
        // then
        for (const tool of ["delete_file", "revert_file"]) expect(await answer(tool, { path })).toContain("/agreements")
        expect(await answer("edit", { path, edits: [{ oldText: "untouched", newText: "changed" }] })).toContain(
          "/agreements",
        )
        expect(readFileSync(at("memory", path), "utf8")).toBe("untouched")
      }
      expect(await answer("read", { path: "agreements.ops" })).not.toContain("untouched")
      expect(await answer("ls", { path: "." })).not.toContain("agreements.ops")
    } finally {
      await close()
    }
  },
)
