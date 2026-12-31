import { afterEach, expect, test } from "bun:test"
import type { GitExec } from "../git"
import { note } from "./completion-dream.test-support"
import { cleanupLinkFixtures, commitAll, git, INVALID, linkFixture, put, read } from "./completion-links.test-support"
import { validateCompletion } from "./completion-validation"
import { integrateValidatedReflection } from "./worktree-integration"

afterEach(cleanupLinkFixtures)

test("#given an invalid destination #when interrupted after every private write #then retry preserves the source and repairs links", async () => {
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
  const proposal = await git(tree.dir, "rev-parse", "HEAD")
  let stop = 1
  const retry = async () => {
    let writes = 0
    const interrupted: GitExec = {
      async run(argv, options) {
        const result = await tree.exec.run(argv, options)
        if (
          argv.some((arg) =>
            [
              "commit",
              "commit-tree",
              "read-tree",
              "update-index",
              "hash-object",
              "write-tree",
              "reset",
              "checkout",
              "rm",
              "add",
            ].includes(arg),
          ) &&
          ++writes === stop
        )
          throw new Error("Interrupted after write")
        return result
      },
    }
    return validateCompletion(tree, tree.baseSha, interrupted, { kind: "dream" })
  }
  let validated = await retry()
  while (validated.status === "failed") {
    expect(validated.detail).toBe("Interrupted after write")
    expect(await git(tree.dir, "rev-parse", "HEAD")).toBe(proposal)
    expect(await git(tree.dir, "status", "--porcelain")).toBe("")
    expect(await read(tree.dir, card)).toContain(moved)
    stop++
    validated = await retry()
  }
  expect(stop).toBeGreaterThan(3)
  expect(await git(tree.dir, "rev-parse", "HEAD")).toBe(proposal)
  expect(await read(tree.dir, source)).toBe(note("Current project"))
  expect(await read(tree.dir, index)).toContain(old)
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
  expect(await git(tree.parent.dir, "ls-files", "--", card)).toBe("")
  expect(await read(tree.parent.dir, source)).toBe(original)
  expect(await read(tree.parent.dir, index)).toContain(next)
})

// Cover every successive write, including the first uninterrupted run. Each
// group uses an independent repository and the same default test deadline.
const starts = [1, 2, 3, 4, 5, 6, 7, 8]
test.each(starts)(
  "#given a crash after each publication write (group %i) #when retried #then one receipt and a clean installed tree remain",
  async (first) => {
    const path = "system/work.md"
    const tree = await linkFixture({ [path]: note("Ready.") })
    const parent = tree.parent.dir
    await put(tree.dir, path, note("Ready.\nReview."))
    await put(tree.dir, "reference/new.md", note("Guide."))
    await commitAll(tree.dir, "Publish notes")
    const validated = await validateCompletion(tree, tree.baseSha, tree.exec, { kind: "dream" })
    if (validated.status !== "valid") throw new Error("expected valid")
    for (let stop = first; ; stop += starts.length) {
      await git(parent, "reset", "--hard", tree.baseSha)
      let step = 0
      const interrupt = () => {
        if (++step === stop) throw new Error("Interrupted")
      }
      const exec: GitExec = {
        async run(argv, options) {
          const result = await tree.exec.run(argv, options)
          if (
            argv.some((arg) =>
              [
                "commit-tree",
                "update-ref",
                "read-tree",
                "merge",
                "merge-tree",
                "update-index",
                "write-tree",
                "hash-object",
              ].includes(arg),
            )
          )
            interrupt()
          return result
        },
      }
      const options = {
        mode: "auto" as const,
        runId: "run-1",
        summary: "Update",
        validated,
        withWriterLock: <T>(op: () => Promise<T>) => op(),
      }
      const instrumented = { ...tree, exec, afterPublicationWrite: interrupt }
      try {
        await integrateValidatedReflection(instrumented, options)
      } catch (error) {
        expect((error as Error).message).toBe("Interrupted")
      }
      const retry = await integrateValidatedReflection(tree, options)
      expect(retry.outcome).toBe("merged")
      expect(await read(parent, path)).toBe(note("Ready.\nReview."))
      expect(await read(parent, "reference/new.md")).toBe(note("Guide."))
      expect(await git(parent, "status", "--porcelain")).toBe("")
      expect(await git(parent, "rev-list", "--merges", "--count", tree.baseSha + "..HEAD")).toBe("1")
      if (step < stop) {
        expect(step).toBeGreaterThan(4)
        break
      }
    }
  },
)
