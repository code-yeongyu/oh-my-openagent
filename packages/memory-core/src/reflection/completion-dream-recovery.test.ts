import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"

import before from "./__fixtures__/lossy-dream/handoff/before.json"
import { land, note } from "./completion-dream.test-support"
import { cleanupLinkFixtures, git, INVALID, read } from "./completion-links.test-support"

afterEach(cleanupLinkFixtures)

const source = "reference/project.md"
const card = "people/min.md"
const middle = "notes/handoff.md"
const project = "Review the entire handoff log."
const review = "Check both release branches."
const deadline = "Min reviews every report before publication."
const kept = "The project is ready for review."

for (const patch of ["move-1.diff", "move-3.diff"]) {
  test(`#given a paraphrased handoff in ${patch} #when the card is restored #then keep the source and merge the guide`, async () => {
    const result = await land(before, async (dir) => {
      await git(dir, "apply", "--", join(import.meta.dir, "__fixtures__", "lossy-dream", "handoff", patch))
      // The captured unified diff represents a deleted file as an empty after-image.
      expect(await read(dir, "reference/old.md")).toBe("")
      await git(dir, "rm", "-q", "-f", "--", "reference/old.md")
    })
    expect(await result.text(source)).toBe(before[source])
    expect(await result.text(card)).toBe(before[card])
    const restored = [card, source, "reference/index.md", "reference/old.md", "system/work.md"] as const
    expect(result.dropped).toEqual([...restored].sort())
    for (const path of restored) expect(await result.text(path)).toBe(before[path])
    expect(await result.text("reference/release.md")).toContain(
      "Verify both release branches before sending the final report.",
    )
  })
}

test("#given a chain with a rewritten last move #when the card returns #then both earlier sources return in turn", async () => {
  const originals = { [source]: note(project), [middle]: note(review), [card]: note(deadline) }
  const result = await land(originals, {
    [source]: note(kept),
    [middle]: note(project),
    [card]: note("Min reviews both branches before publishing."),
  })
  expect(result.dropped).toEqual(Object.keys(originals).sort())
  for (const [path, text] of Object.entries(originals)) expect(await result.text(path)).toBe(text)
})

test("#given two sources condensed into an invalid target #when frontmatter is refused #then both sources survive", async () => {
  const originals = { [source]: note(project), [middle]: note(review) }
  const result = await land(originals, {
    [source]: note(kept),
    [middle]: null,
    [card]: note("Min checks the branches and log.").replace("Project note", INVALID),
  })
  expect(result.dropped).toEqual([middle, card, source])
  for (const [path, text] of Object.entries(originals)) expect(await result.text(path)).toBe(text)
})

test("#given a cycle of moves #when one rewrite is refused #then restoration stops after each original returns once", async () => {
  const originals = { [source]: note(project), [middle]: note(review), [card]: note(deadline + "\n묻지 마") }
  const result = await land(originals, {
    [source]: note(deadline),
    [middle]: note(project),
    [card]: note("Check both branches."),
  })
  expect(result.dropped).toEqual(Object.keys(originals).sort())
  for (const [path, text] of Object.entries(originals)) expect(await result.text(path)).toBe(text)
})

test("#given wants becomes requires #when the original is on a card or in system #then a concurrent reference cut also returns", async () => {
  const line = "Min wants a copy of the entire handoff log before the release is published."
  const rewrite = line.replace("wants", "requires")
  const rule = "system/rules.md"
  const originals = { [source]: note(kept), [card]: note(line), [rule]: note("Rule: " + line) }
  const result = await land(originals, {
    [card]: note(rewrite),
    [rule]: note("Rule: " + rewrite),
    [source]: note("Updated overview."),
  })
  for (const [path, text] of Object.entries(originals)) expect(await result.text(path)).toBe(text)
  expect(result.dropped).toEqual(Object.keys(originals).sort())
})
