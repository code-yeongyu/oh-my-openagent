import { expect, onTestFinished, test } from "bun:test"
import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { buildIdentityPaths, GitMemoryRepo } from "@oh-my-opencode/memory-core"
import { createMemoryIdentityContext } from "./context"
import { componentContext, loadedMemoryConfig, MemoryFakeExtensionAPI, memorySettings } from "./memory.test-support"
import { rmWhenReleased } from "./teardown.test-support"
import { createMemoryWiring } from "./wiring"

async function session(files: Record<string, number>) {
  const root = await mkdtemp(join(tmpdir(), "memory-size-"))
  onTestFinished(() => rmWhenReleased(root))
  const identity = "notes"
  const paths = buildIdentityPaths(root, identity)
  const repo = new GitMemoryRepo({ dir: paths.repo, agentId: identity })
  await repo.init({
    seedFiles: Object.entries(files).map(([relativePath, size]) => ({ relativePath, content: "a".repeat(size) })),
  })
  const context = createMemoryIdentityContext({
    identity,
    identityPaths: paths,
    binding: { identity, repoPathHash: "hash", boundAt: 1 },
  })
  const warnings: string[] = []
  function open() {
    const pi = new MemoryFakeExtensionAPI()
    createMemoryWiring({
      sessions: new Map([["user", { context }]]),
      cwd: () => root,
      env: {},
      loadConfig: () => loadedMemoryConfig(memorySettings()),
    }).registerStatic(pi, componentContext())
    return (preview = false, hasUI = true) =>
      pi.dispatch(
        "before_agent_start",
        { type: "before_agent_start", systemPrompt: "base", prompt: "Hi", preview },
        {
          hasUI,
          sessionManager: { getSessionId: () => "user", getBranch: async () => [] },
          ui: {
            setStatus() {},
            notify(message: string, level: string) {
              if (level === "warning") warnings.push(message)
            },
          },
        },
      )
  }
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], {
      cwd: paths.repo,
    })
    if (result.exitCode) throw new Error(result.stderr.toString())
    return result.stdout.toString().trim()
  }
  const commit = async (changes: Record<string, number>, subject = "Edit") => {
    for (const [path, size] of Object.entries(changes)) await writeFile(join(paths.repo, path), "a".repeat(size))
    git("commit", "-qam", subject)
    return git("rev-parse", "HEAD")
  }
  const turn = open()
  await turn()
  return { git, commit, open, turn, warnings }
}

test("#given two losses between prompts #when two sessions resume #then the person sees each commit and its previous version once", async () => {
  const path = "reference/Long note.md"
  const { commit, turn, open, warnings } = await session({ [path]: 325000, "reference/card.md": 5000 })
  const tool = await commit({ [path]: 1200 }, "Update\n\nOmo-Writer: memory-tool")
  await commit({ [path]: 325000 })
  const personal = await commit({ "reference/card.md": 2499 })

  await turn(true)
  await turn(false, false)
  expect(warnings).toHaveLength(0)
  await Promise.all([turn(), open()()])
  await open()()

  expect(warnings).toHaveLength(2)
  expect(warnings[0]).toContain(tool.slice(0, 12) + "^")
  expect(warnings[0]).toContain("323800")
  expect(warnings[1]).toContain(personal.slice(0, 12) + "^")
})

test("#given a sync merge with several smaller cuts #when memory opens #then the combined loss is measured against the first parent", async () => {
  const files = { "reference/a.md": 30000, "reference/b.md": 30000 }
  const { git, commit, turn, warnings } = await session(files)
  const branch = git("branch", "--show-current")
  git("checkout", "-qb", "incoming")
  await commit({ "reference/a.md": 19000, "reference/b.md": 19000 })
  git("checkout", "-q", branch)
  git("merge", "--no-ff", "-m", "Sync", "incoming")
  const merge = git("rev-parse", "HEAD")

  await turn()

  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain(merge.slice(0, 12))
  expect(warnings[0]).toContain("22000")
})

test("#given an intact rename and cuts at the thresholds #when a large note is later deleted #then only the deletion raises an alarm", async () => {
  const { git, commit, turn, warnings } = await session({
    "reference/a.md": 4096,
    "reference/b.md": 40960,
    "reference/c.md": 5000,
  })
  git("mv", "reference/c.md", "reference/moved.md")
  await commit({ "reference/a.md": 1 })
  await commit({ "reference/b.md": 20480 })
  git("rm", "reference/moved.md")
  const deletion = await commit({})

  await turn()

  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain(deletion.slice(0, 12))
})
