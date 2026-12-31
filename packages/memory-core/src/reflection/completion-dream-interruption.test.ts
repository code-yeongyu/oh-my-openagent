import { afterEach, expect, test } from "bun:test"
import type { GitExec } from "../git"
import { note } from "./completion-dream.test-support"
import { cleanupLinkFixtures, commitAll, git, INVALID, linkFixture, put, read } from "./completion-links.test-support"
import { validateCompletion } from "./completion-validation"
import { integrateValidatedReflection } from "./worktree-integration"

afterEach(cleanupLinkFixtures)

test("#given an invalid destination #when interrupted after every repair commit #then retry preserves the source and repairs links", async () => {
  const source = "reference/project.md"
  const card = "people/min.md"
  const old = "reference/old.md"
  const next = "reference/new.md"
  const index = "reference/index.md"
  const moved = "Review every project update before publication."
  const original = note("Current project\n" + moved)
  const tree = await linkFixture({ [source]: original, [old]: note("Guide"), [index]: note("[[reference/old.md]]") })
  await put(tree.dir, source, note("Current project"))
  await put(tree.dir, card, note(moved).replace("Project note", INVALID))
  await git(tree.dir, "mv", old, next)
  await commitAll(tree.dir, "Move the reminder to a card and rename the guide")
  const interrupted: GitExec = {
    async run(argv, options) {
      const result = await tree.exec.run(argv, options)
      if (argv.includes("commit") && result.code === 0) throw new Error("Interrupted after commit")
      return result
    },
  }
  const retry = () => validateCompletion(tree, tree.baseSha, interrupted, { kind: "dream" })
  const crash = { status: "failed", detail: "Interrupted after commit" } as const
  expect(await retry()).toEqual(crash)
  expect(await git(tree.dir, "ls-files", "--", card)).toBe("")
  expect(await retry()).toEqual(crash)
  expect(await read(tree.dir, source)).toBe(original)
  expect(await retry()).toEqual(crash)
  expect(await read(tree.dir, index)).toContain(next)
  const validated = await retry()
  if (validated.status !== "valid") throw new Error(JSON.stringify(validated))
  expect(validated.dropped?.map(({ path }) => path).sort()).toEqual([card, source])
  const result = await integrateValidatedReflection(tree, {
    mode: "auto",
    runId: "run-1",
    summary: "Recover a repaired dream",
    validated,
    withWriterLock: (operation) => operation(),
  })
  expect(result.outcome).toBe("merged")
  expect(await read(tree.parent.dir, source)).toBe(original)
  expect(await read(tree.parent.dir, index)).toContain(next)
})
