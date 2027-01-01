import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"

import { MemoryFakeExtensionAPI } from "../memory.test-support"
import { fakeCommandContext, fakeDeps, invoke, seededRepo, tempIdentity } from "./commands.test-support"
import { registerMemoryCommand } from "./memory"
import { removeTree } from "../../../../../../test-support/remove-tree"

const tempDirs: string[] = []
const WINDOWS_CLEANUP_RACE_CODES = new Set(["EBUSY", "ENOTEMPTY", "EPERM"])

async function removeTempDir(dir: string): Promise<void> {
  try {
    await removeTree(dir, { maxRetries: 30, retryDelay: 200 })
  } catch (error) {
    // A killed Windows child can retain a temp-directory handle beyond the bounded retry window.
    // Ignore only that platform's known cleanup races; all other cleanup defects still fail loudly.
    if (
      process.platform === "win32" &&
      error instanceof Error &&
      "code" in error &&
      typeof error.code === "string" &&
      WINDOWS_CLEANUP_RACE_CODES.has(error.code)
    )
      return
    throw error
  }
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(removeTempDir))
})

const SEEDS = [
  { relativePath: "agreements.ops", content: "{}\n" },
  { relativePath: "system/persona.md", content: "---\ndescription: Persona\n---\nI am the test persona.\n" },
  {
    relativePath: "system/projects/index.md",
    content: "---\ndescription: Project index\n---\nSee [[external/notes]].\n",
  },
  { relativePath: "external/notes.md", content: "scratch notes\n" },
  { relativePath: "skills/commit/SKILL.md", content: "---\nname: commit\ndescription: Commit helper\n---\n" },
]

describe("/memory", () => {
  test("#given a clean committed repo #when invoked #then the viewer lists HEAD, system bodies, and external names", async () => {
    // given
    const { root, identity } = await tempIdentity()
    tempDirs.push(root)
    const repo = await seededRepo(identity, SEEDS)
    const head = await repo.head()
    const pi = new MemoryFakeExtensionAPI()
    registerMemoryCommand(pi, fakeDeps(identity))
    const ctx = fakeCommandContext()

    // when
    const text = await invoke(pi, "memory", "", ctx)

    // then
    expect(text).toContain(`HEAD: ${(head ?? "").slice(0, 8)}`)
    expect(text).toContain("clean")
    expect(text).toContain("### system/persona.md - Persona")
    expect(text).toContain("I am the test persona.")
    expect(text).toContain("### system/projects/index.md - Project index")
    expect(text).toContain("- external/notes.md")
    expect(text).not.toContain("agreements.ops")
    expect(text).toContain("- skills/commit/SKILL.md")
    expect(text).not.toContain("Uncommitted")
    expect(ctx.ui.notifications.at(-1)?.message).toBe(text)
    expect(ctx.ui.notifications.at(-1)?.level).toBe("info")
  })

  test("#given a dirty working tree #when invoked #then uncommitted changes render in a separate section", async () => {
    // given
    const { root, identity } = await tempIdentity()
    tempDirs.push(root)
    await seededRepo(identity, SEEDS)
    await writeFile(
      join(identity.identityPaths.repo, "system", "persona.md"),
      "---\ndescription: Persona\n---\nchanged\n",
    )
    await writeFile(join(identity.identityPaths.repo, "external", "fresh.md"), "untracked\n")

    const pi = new MemoryFakeExtensionAPI()
    registerMemoryCommand(pi, fakeDeps(identity))
    const ctx = fakeCommandContext()

    // when
    const text = await invoke(pi, "memory", "", ctx)

    // then
    expect(text).toContain("dirty")
    expect(text).toContain("## Uncommitted changes")
    expect(text).toContain("M system/persona.md")
    expect(text).toContain("?? external/fresh.md")
    // committed view still shows the HEAD body, not the dirty one
    expect(text).toContain("I am the test persona.")
    expect(text).not.toContain("changed\n")
  })

  test("#given no repository #when invoked #then an actionable error is returned", async () => {
    // given
    const { root, identity } = await tempIdentity()
    tempDirs.push(root)
    const pi = new MemoryFakeExtensionAPI()
    registerMemoryCommand(pi, fakeDeps(identity))
    const ctx = fakeCommandContext()

    // when
    const text = await invoke(pi, "memory", "", ctx)

    // then
    expect(text).toContain("no memory repository")
    expect(text).toContain("/memfs init")
    expect(ctx.ui.notifications.at(-1)?.level).toBe("error")
  })

  test("#given an unbound session #when invoked #then an actionable error is returned", async () => {
    // given
    const pi = new MemoryFakeExtensionAPI()
    registerMemoryCommand(pi, fakeDeps(undefined))
    const ctx = fakeCommandContext()

    // when
    const text = await invoke(pi, "memory", "", ctx)

    // then
    expect(text).toContain("not bound")
    expect(ctx.ui.notifications.at(-1)?.level).toBe("error")
  })

  test("#given an edit another process left in the repo #when /memory adopt runs #then it is committed as an external edit and the tree is clean (#15411)", async () => {
    // given
    const { root, identity } = await tempIdentity()
    tempDirs.push(root)
    const repo = await seededRepo(identity, SEEDS)
    await writeFile(join(identity.identityPaths.repo, "system/persona.md"), "appended outside the tool\n", {
      flag: "a",
    })
    const pi = new MemoryFakeExtensionAPI()
    registerMemoryCommand(pi, fakeDeps(identity))
    const ctx = fakeCommandContext()

    // when
    const text = await invoke(pi, "memory", "adopt", ctx)
    const again = await invoke(pi, "memory", "adopt", ctx)

    // then
    expect(text).toContain("- system/persona.md")
    expect(ctx.ui.notifications.at(-2)?.level).toBe("info")
    expect(await repo.status()).toBe("")
    expect((await repo.log({ limit: 1 }))[0]?.trailers["Omo-Writer"]).toBe("external")
    expect(await repo.show("HEAD", "system/persona.md")).toContain("appended outside the tool")
    expect(again).toContain("nothing to adopt")
  })
})

test("/memory preserves document lines and indentation while displaying plain text", async () => {
  // given
  const { identity } = await tempIdentity()
  const body = "[\u202eproject] \u001b[32m확인\u001b[0m\n  다음 줄\u0007"
  const content = `---\ndescription: Notes\n---\n\n${body}\n`
  const path = "system/notes.md"
  const repo = await seededRepo(identity, [{ relativePath: path, content }])
  const pi = new MemoryFakeExtensionAPI()
  registerMemoryCommand(pi, fakeDeps(identity))
  const ctx = fakeCommandContext()

  // when
  const reply = await invoke(pi, "memory", "", ctx)

  // then
  expect(reply).toContain("[project] 확인\n  다음 줄")
  expect(reply).not.toMatch(/[\u001b\u0007\u202e]/)
  expect(ctx.ui.notifications).toEqual([{ message: reply, level: "info" }])
  expect(await repo.show("HEAD", path)).toBe(content)
})

test("#given a restricted learner #when checking memory status #then the selected model and manual command are visible", async () => {
  // given
  const { root, identity } = await tempIdentity()
  tempDirs.push(root)
  const pi = new MemoryFakeExtensionAPI()
  registerMemoryCommand(pi, {
    ...fakeDeps(identity),
    factsSink: { async reconcile() {}, learner: () => "relay/unknown" },
  })
  // when
  const output = await invoke(pi, "memory", "status", fakeCommandContext())
  // then
  expect(output).toContain("relay/unknown")
  expect(output).toContain("/agreements add")
})
