import { afterEach, expect, test } from "bun:test"

import { renderMemoryFile } from "../memfs/frontmatter"
import { land, note } from "./completion-dream.test-support"
import { cleanupLinkFixtures, INVALID } from "./completion-links.test-support"

afterEach(cleanupLinkFixtures)

const source = "reference/project.md"
const card = "people/min/profile.md"
const work = "system/work.md"
const detail = "Check the full release record before publishing."
const keeper = "This part stays in place."
const instruction = "Always ask before posting."
const typo = "Always ask before costing."

test("#given two edited reference notes #when a card is restored #then recover both the move and the separate cut", async () => {
  const other = "reference/other.md"
  const result = await land(
    { [source]: note(detail + "\n" + keeper), [card]: note(instruction), [other]: note("Retired build instructions.") },
    { [source]: note(keeper), [card]: note(typo + "\n" + detail), [other]: note(keeper) },
  )
  expect(await result.text(source)).toContain(detail)
  expect(await result.text(other)).toBe(note("Retired build instructions."))
  expect(result.dropped).toEqual([card, other, source])
})

test("#given a three-note chain #when the last card is restored #then the handoff and the archive return too", async () => {
  const middle = "notes/handoff.md"
  const result = await land(
    {
      "ARCHIVE.md": note(detail + "\n" + keeper),
      [middle]: note("Check both release branches."),
      [card]: note(instruction),
    },
    { "ARCHIVE.md": note(keeper), [middle]: note(detail), [card]: note(typo + "\nCheck both release branches.") },
  )
  expect(await result.text("ARCHIVE.md")).toContain(detail)
  expect(await result.text(middle)).toBe(note("Check both release branches."))
  expect(result.dropped).toEqual(["ARCHIVE.md", middle, card])
})

test("#given a newer edit by another writer #when the destination is restored #then the parent keeps the newer source", async () => {
  const old = note([detail, keeper, "Additional background."].join("\n"))
  const newer = old + "A newer observation from the writer.\n"
  const result = await land(
    { [source]: old, [card]: note(instruction) },
    { [source]: note(keeper + "\nAdditional background."), [card]: note(typo + "\n" + detail) },
    { [source]: newer },
  )
  expect(await result.text(source)).toBe(newer)
})

test("#given a deleted note #when invalid frontmatter removes its destination before line checks #then the source returns", async () => {
  const path = "notes/handoff.md"
  const result = await land(
    { [path]: note(detail) },
    {
      [path]: null,
      [card]: renderMemoryFile({ description: INVALID }, detail + "\n"),
    },
  )
  expect(result.dropped).toEqual([path, card])
  expect(await result.text(path)).toBe(note(detail))
})

test("#given a moved line #when the destination contains the line only as a label #then the source returns", async () => {
  const result = await land(
    { [source]: note(detail + "\n" + keeper) },
    {
      [source]: note(keeper),
      "reference/index.md": note("[[missing|" + detail + "]]"),
    },
  )
  expect(await result.text(source)).toContain(detail)
})

test("#given a relative Markdown link #when its file moves #then the new link lands with its target", async () => {
  const next = "reference/new.md"
  const link = (path: string) => note(`Do the checks in [the project plan](../${path}) before releasing.`)
  const result = await land(
    { [source]: note(detail), [work]: link(source) },
    { [source]: null, [next]: note(detail), [work]: link(next) },
  )
  expect(await result.text(work)).toBe(link(next))
  expect(await result.text(next)).toBe(note(detail))
  expect(result.dropped).toEqual([])
})

test("#given external links #when one changes case and another disappears #then both original URLs survive", async () => {
  const first = note("Read [the release guide](https://example.org/Release).")
  const second = note("Read [the release guide](https://example.org/other).")
  const result = await land(
    { [work]: first, [card]: second },
    { [work]: note("Read [the release guide](https://example.org/release)."), [card]: note("Read the release guide.") },
  )
  expect(await result.text(work)).toBe(first)
  expect(await result.text(card)).toBe(second)
})

test("#given an external link alone #when a note points to it #then it supplies content for both notes", async () => {
  const url = note("[Guide](https://example.org/guide)")
  const result = await land(
    { [source]: note("") },
    { [source]: url, "reference/index.md": note("[[reference/project]]") },
  )
  expect(await result.text(source)).toBe(url)
  expect(result.dropped).toEqual([])
})

test("#given short wide instructions and sentence headings #when removed #then they survive in the merged tree", async () => {
  const before = {
    [work]: note("돈은 절대 쓰지 마"),
    [card]: note("묻지 마"),
    [source]: note("배포하지마세요"),
    "system/policy.md": note("## Ask before sending anything."),
  }
  const result = await land(before, {
    [work]: note(keeper),
    [card]: note(keeper),
    [source]: null,
    "system/policy.md": note(keeper),
  })
  expect(result.dropped).toEqual(Object.keys(before).sort())
  for (const [path, text] of Object.entries(before)) expect(await result.text(path)).toBe(text)
})

test("#given identical instructions on different cards #when lines move #then only that person or external notes can keep them", async () => {
  const other = "people/lee/profile.md"
  const result = await land(
    {
      [card]: note("묻지 마"),
      [other]: note("묻지 마"),
      "people/min/details.md": note(instruction),
      "people/lee/details.md": note(detail),
    },
    {
      [card]: note(keeper),
      "people/min/details.md": null,
      "people/min/log.md": note(instruction),
      "people/lee/details.md": null,
      [source]: note(detail),
    },
  )
  expect(await result.text(card)).toBe(note("묻지 마"))
  expect(result.dropped).toEqual([card])
})

for (const [path, text] of [
  [card, "금지"],
  [source, "발송 금지"],
  [work, "## Never email drafts"],
] as const) {
  test(`#given ${text} #when the only copy disappears from ${path} #then restore the note`, async () => {
    const result = await land({ [path]: note(text) }, { [path]: path === source ? null : note(keeper) })
    expect(result.dropped).toEqual([path])
    expect(await result.text(path)).toBe(note(text))
  })
}

test("#given a partial refusal #when a reference heading is cut #then restore the heading and every non-blank markup line", async () => {
  const markup = note("---\n-\n*\n1.\n##\n- - -\n- [ ]\n" + keeper)
  const original = note("## Never email drafts\n" + keeper)
  const result = await land(
    { [source]: original, [work]: note(instruction), [card]: markup },
    { [source]: note(keeper), [work]: note(typo), [card]: note(keeper) },
  )
  expect(result.dropped).toEqual([card, source, work])
  expect(await result.text(source)).toBe(original)
  expect(await result.text(card)).toBe(markup)
})
