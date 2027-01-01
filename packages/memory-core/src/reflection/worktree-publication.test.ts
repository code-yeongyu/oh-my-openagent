import { extraParentSteps } from "./worktree-preview.test-support"
import { afterEach, beforeAll, describe, expect, test } from "bun:test"
import type { GitExec } from "../git"
import { note } from "./completion-dream.test-support"
import {
  cleanupLinkFixtures,
  commitAll,
  fixtureCopies,
  git,
  linkFixture,
  put,
  read,
} from "./completion-links.test-support"
import { validateCompletion } from "./completion-validation"
import { integrateValidatedReflection } from "./worktree-integration"

afterEach(cleanupLinkFixtures)
const a = "system/a.md"
const b = "reference/b.md"
const guide = "reference/guide.md"
const rule = "Never send drafts."
const both = note(rule + "\nRead the draft.")
const shorter = note("Read the draft.")

const prepare = fixtureCopies(async (kind: "dream" | "reflection", copy = false) => {
  const tree = await linkFixture({ [a]: both, [b]: both })
  await put(tree.dir, a, copy ? note("New draft.") : shorter)
  // Both copies count. Move this occurrence intact so the dream reaches publication.
  if (copy || kind === "dream") await put(tree.dir, guide, note(rule))
  await commitAll(tree.dir, "Consolidate notes")
  const validated = await validateCompletion(tree, tree.baseSha, tree.exec, { kind })
  if (validated.status !== "valid") throw new Error(JSON.stringify(validated))
  return { tree, validated }
})
async function publication(kind: "dream" | "reflection", copy = false) {
  const { tree, validated } = await prepare(kind, copy)
  const parent = tree.parent.dir
  const publish = async (before: (argv: readonly string[]) => Promise<void>) => {
    const exec: GitExec = {
      async run(argv, options) {
        if (options.cwd === parent) await before(argv)
        return tree.exec.run(argv, options)
      },
    }
    return integrateValidatedReflection(
      { ...tree, exec },
      {
        mode: "auto",
        runId: "run-1",
        summary: "tidy up",
        validated,
        withWriterLock: (op) => op(),
      },
    )
  }
  return { tree, parent, publish }
}

async function expectMove(tree: Awaited<ReturnType<typeof linkFixture>>, revision = "HEAD") {
  for (const [path, expected] of [
    [a, shorter],
    [b, both],
    [guide, note(rule)],
  ] as const) {
    const result = await tree.exec.run(["show", revision + ":" + path], { cwd: tree.parent.dir, timeoutMs: 30_000 })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(expected)
  }
}

const publishing = (argv: readonly string[]) => argv.includes("read-tree")

for (const kind of ["dream", "reflection"] as const) {
  describe(`#given a ${kind}`, () => {
    beforeAll(async () => {
      await prepare(kind, false)
      await cleanupLinkFixtures()
    })
    const boundaries = (kind === "dream" ? 22 : 21) + extraParentSteps
    test(`#when published #then the trace covers every boundary up to the index lock`, async () => {
      const { tree, publish } = await publication(kind)
      const steps: string[][] = []
      const trace = await publish(async (argv) => {
        steps.push([...argv])
      })
      expect(trace.outcome).toBe("merged")
      if (kind === "dream") await expectMove(tree)
      const last = steps.findIndex(publishing)
      expect(last + 1).toBe(boundaries)
      expect(steps.some((argv) => argv.includes("merge") || argv.includes("--merge"))).toBe(false)
    })
    for (const action of ["commit", "stage", "edit"] as const) {
      for (let at = boundaries - 1; at >= 0; at--) {
        test(`#when a person makes a raw ${action} before the index lock at boundary ${at} #then preserve both file and index`, async () => {
          const { tree, parent, publish } = await publication(kind)
          let step = 0
          let owner = tree.baseSha
          let statusChecked = false
          let held = false
          const result = await publish(async (argv) => {
            const inject = step++ === at
            if (inject) held = action !== "commit" && !statusChecked
            if (argv.includes("status")) statusChecked = true
            if (!inject) return
            await put(parent, b, shorter)
            if (action === "stage") await git(parent, "add", "--", b)
            if (action === "commit") {
              await commitAll(parent, "Keep just the first copy")
              owner = await git(parent, "rev-parse", "HEAD")
            }
          })
          expect(step).toBeGreaterThan(at)
          expect(await read(parent, b)).toBe(shorter)
          expect(await git(parent, "show", ":" + b)).toBe((action === "edit" ? both : shorter).trim())
          expect(await read(parent, a)).toBe(both)
          expect(await git(parent, "rev-parse", "HEAD")).toBe(owner)
          expect(result.outcome).not.toBe("merged")
          if (kind === "dream") {
            if (held) expect(result.outcome).toBe("parent_dirty")
            else expect(result.reason).toBe("outdated_dream")
            expect(await git(parent, "ls-files", "--", guide)).toBe("")
          }
        })
      }
    }
  })
  test(`#given an unrelated sentence staged in a ${kind} #when preparing the index #then no rollback can erase it (#18309)`, async () => {
    const { parent, publish } = await publication(kind)
    const newText = both + "The owner writes a new sentence.\n"
    let injected = false
    await publish(async (argv) => {
      if (!publishing(argv) || injected) return
      injected = true
      await put(parent, b, newText)
      await git(parent, "add", "--", b)
    })
    expect(injected).toBe(true)
    expect(await read(parent, b)).toBe(newText)
    expect(await git(parent, "show", ":" + b)).toBe(newText.trim())
  })
}

test("#given a restored source #when a raw commit removes its instruction just before publishing #then no copy returns", async () => {
  const { parent, publish } = await publication("dream", true)
  let changed = false
  const result = await publish(async (argv) => {
    if (changed || !publishing(argv)) return
    changed = true
    await put(parent, a, shorter)
    await commitAll(parent, "Delete the original")
  })
  expect(changed).toBe(true)
  expect(result.reason).toBe("outdated_dream")
  expect(await read(parent, a)).toBe(shorter)
  expect(await git(parent, "ls-files", "reference/guide.md")).toBe("")
})

test("#given disjoint commits #when preparing the index #then retry on the writer's exact HEAD and bound repeated misses", async () => {
  for (const always of [false, true]) {
    const { tree, parent, publish } = await publication("dream")
    let attempts = 0
    let owner = ""
    const result = await publish(async (argv) => {
      if (!publishing(argv) || (!always && attempts)) return
      await put(parent, "other.md", note("Update " + ++attempts))
      await commitAll(parent, "Update another file")
      owner = await git(parent, "rev-parse", "HEAD")
    })
    expect(attempts).toBeGreaterThanOrEqual(1)
    if (always) {
      expect(result.reason).toBe("outdated_dream")
      expect(attempts).toBeGreaterThan(1)
      expect(attempts).toBeLessThanOrEqual(5)
      expect(await git(parent, "rev-parse", "HEAD")).toBe(owner)
    } else {
      expect(result.outcome).toBe("merged")
      expect(await git(parent, "rev-parse", "HEAD^1")).toBe(owner)
      await expectMove(tree)
    }
  }
})

test("#given a late edit #when installing the file #then the person's last bytes win", async () => {
  const { parent, tree, publish } = await publication("dream")
  let injected = false
  const mine = note("A later instruction.")
  const result = await publish(async (argv) => {
    if (!injected && (argv.includes("merge") || (await git(parent, "rev-parse", "HEAD")) !== tree.baseSha)) {
      injected = true
      await put(parent, a, mine)
    }
  })
  expect(injected).toBe(true)
  expect(await read(parent, a)).toBe(mine)
  expect(result.outcome).toBe("merged")
  expect(await git(parent, "diff", "--cached", "--name-only")).toBe("")
  expect(await git(parent, "ls-files", "-u")).toBe("")
  expect(await git(parent, "rev-parse", "HEAD^^")).toBe(tree.baseSha)
  await expectMove(tree, "HEAD^")
})

test("#given an overlapping staged edit #when preparation stops #then recovery preserves both copies of the writer's state", async () => {
  const { tree, parent, publish } = await publication("dream")
  let injected = false
  await publish(async (argv) => {
    if (!injected && publishing(argv)) {
      injected = true
      await put(parent, b, shorter)
      await git(parent, "add", b)
      return
    }
    if (injected) throw new Error("stopped")
  }).catch((error) => expect(error.message).toBe("stopped"))
  expect(injected).toBe(true)
  const result = await publish(async () => {})
  expect(await read(parent, b)).toBe(shorter)
  expect(await git(parent, "show", ":" + b)).toBe(shorter.trim())
  expect(await read(parent, a)).toBe(both)
  expect(await git(parent, "rev-parse", "HEAD")).toBe(tree.baseSha)
  expect(result.outcome).toBe("parent_dirty")
})
