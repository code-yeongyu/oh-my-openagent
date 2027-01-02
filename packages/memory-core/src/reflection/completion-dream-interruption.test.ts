import { extraPreviewWrites } from "./worktree-preview.test-support"
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import type { GitExec } from "../git"
import { note } from "./completion-dream.test-support"
import {
  cleanupLinkFixtures,
  commitAll,
  fixtureCopies,
  git,
  INVALID,
  linkFixture,
  put,
  read,
} from "./completion-links.test-support"
import { validateCompletion } from "./completion-validation"
import { integrateValidatedReflection } from "./worktree-integration"

describe("#given an invalid destination", () => {
  const source = "reference/project.md"
  const card = "people/min.md"
  const old = "reference/old.md"
  const next = "reference/new.md"
  const index = "reference/index.md"
  const moved = "Review every project update before publication."
  const original = note("Current project\n" + moved)
  let tree: Awaited<ReturnType<typeof linkFixture>>
  let proposal: string
  beforeAll(async () => {
    tree = await linkFixture({ [source]: original, [old]: note("Guide"), [index]: note("[[reference/old.md]]") })
    await put(tree.dir, source, note("Current project"))
    await put(tree.dir, card, note(moved).replace("Project note", INVALID))
    await git(tree.dir, "mv", old, next)
    await commitAll(tree.dir, "Move the reminder to a card and rename the guide")
    proposal = await git(tree.dir, "rev-parse", "HEAD")
  })
  afterAll(cleanupLinkFixtures)
  const lastWrite = 14
  async function attempt(stop: number) {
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
    const validated = await validateCompletion(tree, tree.baseSha, interrupted, { kind: "dream" })
    expect(writes).toBe(Math.min(stop, lastWrite))
    return validated
  }
  // Retry on the same private worktree so residue from earlier stops is visible.
  for (let stop = 1; stop <= lastWrite; stop++) {
    test(`#when interrupted after private write ${stop} #then the proposal remains intact`, async () => {
      const validated = await attempt(stop)
      if (validated.status !== "failed") throw new Error(JSON.stringify(validated))
      expect(validated.detail).toBe("Interrupted after write")
      expect(await git(tree.dir, "rev-parse", "HEAD")).toBe(proposal)
      expect(await git(tree.dir, "status", "--porcelain")).toBe("")
      expect(await read(tree.dir, card)).toContain(moved)
    })
  }
  describe("#when retried after the last private write", () => {
    let validation: Awaited<ReturnType<typeof attempt>>
    beforeAll(async () => {
      validation = await attempt(lastWrite + 1)
    })
    test("#then the source survives and links are repaired", async () => {
      const validated = validation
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
  })
})

describe("#given a crash during publication", () => {
  afterEach(cleanupLinkFixtures)
  const path = "system/work.md"
  const prepare = fixtureCopies(async () => {
    const tree = await linkFixture({ [path]: note("Ready.") })
    await put(tree.dir, path, note("Ready.\nReview."))
    await put(tree.dir, "reference/new.md", note("Guide."))
    await commitAll(tree.dir, "Publish notes")
    const validated = await validateCompletion(tree, tree.baseSha, tree.exec, { kind: "dream" })
    if (validated.status !== "valid") throw new Error("expected valid")
    return { tree, validated }
  })
  beforeAll(async () => {
    await prepare()
    await cleanupLinkFixtures()
  })
  const writes = 37 + extraPreviewWrites
  for (let stop = 1; stop <= writes + 8; stop++) {
    describe(`#when stopped at publication write ${stop}`, () => {
      let fixture: Awaited<ReturnType<typeof prepare>>
      const options = () => ({
        mode: "auto" as const,
        runId: "run-1",
        summary: "Update",
        validated: fixture.validated,
        withWriterLock: <T>(op: () => Promise<T>) => op(),
      })
      beforeAll(async () => {
        fixture = await prepare()
        const { tree } = fixture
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
                  "worktree",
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
        const instrumented = { ...tree, exec, afterPublicationWrite: interrupt }
        try {
          await integrateValidatedReflection(instrumented, options())
        } catch (error) {
          expect((error as Error).message).toBe("Interrupted")
        }
        if (stop > writes) expect(step).toBe(writes)
        else expect(step).toBeGreaterThanOrEqual(stop)
      })
      test("#then retry leaves one receipt and a clean installed tree", async () => {
        const { tree } = fixture
        const parent = tree.parent.dir
        const retry = await integrateValidatedReflection(tree, options())
        expect(retry.outcome).toBe("merged")
        expect(await read(parent, path)).toBe(note("Ready.\nReview."))
        expect(await read(parent, "reference/new.md")).toBe(note("Guide."))
        expect(await git(parent, "status", "--porcelain")).toBe("")
        expect(await git(parent, "rev-list", "--merges", "--count", tree.baseSha + "..HEAD")).toBe("1")
      })
    })
  }
})
