import { afterEach, expect, test } from "bun:test"
import { chmod, readFile, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { GitExec } from "../git"
import { cleanupLinkFixtures, commitAll, git, linkFixture, put, read } from "./completion-links.test-support"
import { REFLECTION_ORPHAN_GRACE_MS, sweepReflectionOrphans } from "./orphan-sweep"
import { integrateValidatedReflection } from "./worktree-integration"

afterEach(cleanupLinkFixtures)

async function setup() {
  const tree = await linkFixture({ "a.md": "first\nsecond\nthird\n" })
  const parent = tree.parent.dir
  await put(tree.dir, "a.md", "first\nsecond\nthird\nupdated\n")
  await commitAll(tree.dir, "Edit the note")
  const tipSha = await git(tree.dir, "rev-parse", "HEAD")
  const probes: string[][] = []
  const unsupported = { code: 129, stdout: "", stderr: "unsupported" }
  const legacy: GitExec["run"] = async (args, options) => {
    if (args[0] === "merge-tree") {
      probes.push(args.slice(2))
      return unsupported
    }
    if (args[0] === "hook") return unsupported
    if (args[0] === "--list-cmds=builtins") return { code: 0, stdout: "merge\n", stderr: "" }
    return tree.exec.run(args, options)
  }
  const integrate = (run = legacy) =>
    integrateValidatedReflection(
      { ...tree, exec: { run } },
      {
        mode: "auto",
        runId: "run-1",
        summary: "edited note",
        validated: { tipSha, changedPaths: ["a.md"] },
        withWriterLock: (op) => op(),
      },
    )
  const snapshot = async () => ({
    list: await git(parent, "worktree", "list", "--porcelain"),
    config: await readFile(tree.commonConfigPath),
    index: await readFile(join(parent, ".git", "index")),
    text: await read(parent, "a.md"),
  })
  return { tree, parent, integrate, legacy, probes, snapshot, tipSha }
}

test("#given Git without a merge preview or hook command #when the parent renamed a note #then merge the edit into its new name and leave no extra checkout", async () => {
  const { parent, integrate, probes, tipSha } = await setup()
  await git(parent, "mv", "a.md", "b.md")
  await commitAll(parent, "Rename the note")
  const head = await git(parent, "rev-parse", "HEAD")
  const list = () =>
    git(parent, "worktree", "list", "--porcelain").then((s) => s.split("\n").filter((x) => x.startsWith("worktree ")))
  const before = await list()
  await rm(join(parent, ".git/hooks/commit-msg"), { force: true })
  expect((await integrate()).outcome).toBe("merged")
  expect(probes).toEqual([
    [head, tipSha],
    [head, head],
  ])
  expect(await read(parent, "b.md")).toBe("first\nsecond\nthird\nupdated\n")
  expect(await list()).toEqual(before)
})

test("#given an older Git and a genuine conflict #when previewing #then the conflict stays outside the parent", async () => {
  const { parent, integrate, snapshot } = await setup()
  await put(parent, "a.md", "first\nsecond\nthird\nmine\n")
  await commitAll(parent, "My version")
  const before = await snapshot()
  expect((await integrate()).outcome).toBe("merge_conflict")
  expect(await snapshot()).toEqual(before)
})

test("#given a stopped private merge #when the orphan sweep runs #then only the detached preview disappears", async () => {
  const { tree, parent, integrate, legacy, snapshot } = await setup()
  const before = await snapshot()
  let stopped = false
  await expect(
    integrate(async (args, options) => {
      if (options.cwd !== parent && options.cwd !== tree.dir) stopped = true
      if (stopped) throw new Error("stopped")
      return legacy(args, options)
    }),
  ).rejects.toThrow("stopped")
  const receipts = await sweepReflectionOrphans(tree.parent, dirname(tree.dir), {
    now: Date.now() + REFLECTION_ORPHAN_GRACE_MS,
    liveRunIds: new Set(["run-1"]),
  })
  expect(receipts).toMatchObject([{ kind: "worktree", removed: true }])
  expect(await snapshot()).toEqual(before)
})

test("#given Git supports previews but the actual preview fails #when the control succeeds #then keep the error", async () => {
  const { integrate, legacy, snapshot } = await setup()
  const before = await snapshot()
  let controls = 0
  const result = await integrate(async (args, options) => {
    if (args[0] === "merge-tree" && args[2] === args[3]) {
      controls++
      return { code: 0, stdout: "", stderr: "" }
    }
    return legacy(args, options)
  })
  expect(controls).toBe(1)
  expect(result).toMatchObject({ outcome: "failed", detail: "unsupported" })
  expect(await snapshot()).toEqual(before)
})

for (const supported of [false, true]) {
  test(`#given a refusing commit-msg hook and Git ${supported ? "with" : "without"} hook run #when saving #then give it the message once in the parent and honor the veto`, async () => {
    const { parent, integrate, legacy, snapshot, tree } = await setup()
    const hook = ".git/hooks/commit-msg"
    await put(parent, hook, '#!/bin/sh\ncat "$1" >> .git/seen\nexit 13\n')
    await chmod(join(parent, hook), 0o755)
    const before = await snapshot()
    const result = await integrate(supported ? tree.exec.run.bind(tree.exec) : legacy)
    expect(result.outcome).toBe("failed")
    expect(await read(parent, ".git/seen")).toBe("merge(reflection): edited note\n\nOmo-Run: run-1\n")
    expect(await snapshot()).toEqual(before)
  })
}
