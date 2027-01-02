import { afterEach, expect, test } from "bun:test"

import { note } from "./completion-dream.test-support"
import { cleanupLinkFixtures, commitAll, git, linkFixture, put, read } from "./completion-links.test-support"
import { validateCompletion } from "./completion-validation"
import { integrateValidatedReflection } from "./worktree-integration"

afterEach(cleanupLinkFixtures)

const work = "system/work.md"
const guide = "reference/guide.md"
const other = "reference/other.md"
const rule = "Send the draft to the editor."
const keep = "Check the release date."
const both = note(rule + "\n" + keep)
const stale = { outcome: "no_changes", reason: "outdated_dream" } as const

async function race(
  seed: Record<string, string>,
  proposal: Record<string, string | null>,
  writer: (dir: string) => Promise<void>,
  order: "before validation" | "after validation",
) {
  const tree = await linkFixture(seed)
  const parent = tree.parent.dir
  let head = ""
  async function write() {
    await writer(parent)
    await commitAll(parent, "Owner updates memory")
    head = await git(parent, "rev-parse", "HEAD")
  }
  if (order === "before validation") await write()
  for (const [path, text] of Object.entries(proposal)) {
    if (text === null) await git(tree.dir, "rm", "--", path)
    else await put(tree.dir, path, text)
  }
  await commitAll(tree.dir, "Organize the notes")
  const validated = await validateCompletion(tree, tree.baseSha, tree.exec, { kind: "dream" })
  if (validated.status !== "valid") throw new Error(JSON.stringify(validated))
  const result = await integrateValidatedReflection(tree, {
    mode: "auto",
    runId: "run-1",
    summary: "Organize notes",
    validated,
    withWriterLock: async (operation) => {
      if (order === "after validation") await write()
      return operation()
    },
  })
  return { parent, result, head, current: await git(parent, "rev-parse", "HEAD") }
}

for (const order of ["before validation", "after validation"] as const) {
  test(`#given an owner deletion ${order} #when repair undoes a conflict #then the guide cannot resurrect it`, async () => {
    const run = await race(
      { [work]: both, [guide]: note("Release guide") },
      { [work]: note("See the guide."), [guide]: note("Release guide\n" + rule) },
      (dir) => put(dir, work, note(keep)),
      order,
    )
    expect(await read(run.parent, work)).toBe(note(keep))
    expect(await read(run.parent, guide)).toBe(note("Release guide"))
    expect(run.current).toBe(run.head)
    expect(run.result).toEqual(stale)
  })

  test(`#given opposite duplicate removals ${order} #when both writers act #then the owner's copy survives`, async () => {
    const [first, second] = order === "before validation" ? ([work, guide] as const) : ([guide, work] as const)
    const run = await race(
      { [work]: both, [guide]: both },
      { [first]: note(keep), [other]: note(rule) },
      (dir) => put(dir, second, note(keep)),
      order,
    )
    expect(await git(run.parent, "ls-files", "--", other)).toBe("")
    expect(await read(run.parent, first)).toBe(both)
    expect(await read(run.parent, second)).toBe(note(keep))
    expect(run.current).toBe(run.head)
    expect(run.result).toEqual(stale)
  })
}

test("#given a removed link target #when paths are disjoint #then revalidation rejects the newly hollow note", async () => {
  const run = await race(
    { [guide]: note(rule) },
    { [other]: note("[[reference/guide]]") },
    async (dir) => {
      await git(dir, "rm", guide)
    },
    "after validation",
  )
  expect(run.current).toBe(run.head)
  expect(run.result).toEqual(stale)
})

test("#given a line moved by the owner #when the dream also moves it #then even a surviving copy does not permit the merge", async () => {
  const run = await race(
    { [work]: both, [other]: both },
    { [work]: note(keep), [guide]: note(rule) },
    async (dir) => {
      await put(dir, other, note(keep))
      await put(dir, "reference/owner.md", note("- SEND the draft to the editor."))
    },
    "before validation",
  )
  expect(run.current).toBe(run.head)
  expect(run.result).toEqual(stale)
})

test("#given a later writer #when an overlap was reverted hold the dream, but allow unrelated work on the new base", async () => {
  const proposal = { [work]: note(keep + "\n" + rule) }
  const seed = { [work]: note(keep), [other]: note(keep) }
  const unrelated = await race(
    seed,
    proposal,
    (dir) => put(dir, other, both.replace(rule, "Friday")),
    "after validation",
  )
  expect(unrelated.result.outcome).toBe("merged")
  expect(await read(unrelated.parent, work)).toBe(proposal[work])
  expect(await read(unrelated.parent, other)).toContain("Friday")
  const reverted = await race(
    seed,
    proposal,
    async (dir) => {
      await put(dir, work, note("Friday"))
      await commitAll(dir, "Owner edits the same path")
      await put(dir, work, seed[work])
    },
    "after validation",
  )
  expect(reverted.current).toBe(reverted.head)
  expect(reverted.result).toEqual(stale)
})

test("#given a refused edit #when another writer removes the same line from a different note #then even a repaired proposal is stale", async () => {
  const run = await race(
    { [work]: both, [other]: note(rule), [guide]: note("Plan") },
    { [work]: note("Summary."), [guide]: note("Plan\nReview plan") },
    (dir) => put(dir, other, note("New plan")),
    "after validation",
  )
  expect(run.current).toBe(run.head)
  expect(run.result).toEqual(stale)
})

test("#given a new incoming link #when the dream would break the owner's note #then defer the rename", async () => {
  const run = await race(
    { [guide]: both },
    { [guide]: null, [other]: both },
    (dir) => put(dir, work, note("Read [[reference/guide]].")),
    "after validation",
  )
  expect(run.current).toBe(run.head)
  expect(run.result).toEqual(stale)
})

test("#given a shared new heading #when the writer also reformats a line the dream moves #then only the latter overlaps", async () => {
  const seed = { [other]: both, [work]: both }
  // The heading cannot replace the second instruction. Keep that copy in the guide.
  const proposal = { [work]: note("## Friday\n" + keep), [guide]: note(rule) }
  const unrelated = await race(seed, proposal, (dir) => put(dir, other, both + "## Friday\n"), "before validation")
  expect(unrelated.result.outcome).toBe("merged")
  expect(await read(unrelated.parent, work)).toBe(proposal[work])
  expect(await read(unrelated.parent, guide)).toBe(note(rule))
  expect(await read(unrelated.parent, other)).toBe(both + "## Friday\n")
  const overlap = await race(
    seed,
    proposal,
    (dir) => put(dir, other, both.replace(rule, "- " + rule)),
    "after validation",
  )
  expect(overlap.current).toBe(overlap.head)
  expect(overlap.result).toEqual(stale)
  expect(await read(overlap.parent, work)).toBe(both)
  expect(await git(overlap.parent, "ls-files", "--", guide)).toBe("")
})
