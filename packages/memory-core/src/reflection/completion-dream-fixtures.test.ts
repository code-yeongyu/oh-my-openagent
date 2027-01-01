import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"
import { renderMemoryFile } from "../memfs/frontmatter"
import { cleanupLinkFixtures, read } from "./completion-links.test-support"
import { screen as dream } from "./completion-dream.test-support"

afterEach(cleanupLinkFixtures)

const note = (body: string, description = "Test note") => renderMemoryFile({ description }, body + "\n")
const fixture = (name: string, phase: "before" | "after", path: string) =>
  read(join(import.meta.dir, "__fixtures__", "lossy-dream", name, phase), path)

test("#given D2 #when the claimed destination lacks 60 lines #then restore the card and omit the unrelated new note", async () => {
  const card = "people/partner.md"
  const destination = "reference/releases.md"
  const { result } = await dream(
    { [card]: await fixture("D2", "before", card) },
    {
      [card]: await fixture("D2", "after", card),
      [destination]: await fixture("D2", "after", destination),
    },
  )
  expect(result.status).toBe("no_changes")
  expect(result.dropped).toEqual([
    { path: card, reason: expect.stringMatching(/\b60 lines\b/) },
    { path: destination, reason: expect.any(String) },
  ])
})

test("#given a move to reference and a link update #when a heading and a short number vanish #then only its source is restored", async () => {
  const body = "Keep the complete release checklist."
  const { result } = await dream(
    {
      "system/move.md": note(body),
      "system/links.md": note("Check the release checklist [[system/move]] before merging."),
      "system/edit.md": note(
        "## Heading to remove\n\n- 12345678901\n* 123456789012\n1. Check   the BUILD\nKeep the short description.",
      ),
      "reference/existing.md": note("check the build"),
    },
    {
      "system/move.md": null,
      "reference/move.md": note(body),
      "system/links.md": note("Check the release checklist [[reference/move.md]] before merging."),
      "system/edit.md": note("Keep the short description.\n# 123456789012", "123456789012"),
    },
  )
  expect(result.dropped).toEqual([{ path: "system/edit.md", reason: expect.stringMatching(/\b4 lines\b/) }])
  expect(result.changedPaths).toEqual(["reference/move.md", "system/links.md", "system/move.md"])
})

test("#given forgotten notes and old facts #when a summary omits their lines #then neither the summary nor the deletions land", async () => {
  const facts = "notes/facts/2025-01.md"
  const forgotten = "notes/temporary.md"
  const archive = "- 2025-01 (notes/facts/2025-01.md): released the package."
  const lost = ["people/partner.md", "reference/guide.md", "system/preferences.md"]
  const before = {
    [facts]: note("The package was released in January after review."),
    [forgotten]: note("The user asked to forget this detail."),
    "skills/build/SKILL.md": note("Run the tests after publishing."),
    ...Object.fromEntries(lost.map((path) => [path, note("Keep the details from " + path)])),
  }
  const edits = {
    [facts]: null,
    [forgotten]: null,
    "ARCHIVE.md": archive + "\n",
    "skills/build/SKILL.md": note("Run the tests before publishing."),
  }
  for (const extra of [[], lost]) {
    const { result, putBack } = await dream(before, {
      ...edits,
      ...Object.fromEntries(extra.map((path) => [path, null])),
    })
    expect(result.status).toBe("no_changes")
    expect(putBack).toEqual([...Object.keys(edits), ...extra].sort())
  }
})

test("#given a chain of moves #when each destination is itself restored #then none of the earlier notes lose text", async () => {
  const paths = ["a", "b", "c", "d", "e"].map((id) => "system/" + id + ".md")
  const before = Object.fromEntries(paths.map((path) => [path, note("Original line from " + path)]))
  const { result } = await dream(
    { ...before, "notes/other.md": note("Prior note.") },
    {
      ...Object.fromEntries(paths.map((path, i) => [path, Object.values(before)[i - 1] ?? null])),
      "notes/other.md": note("Prior note.\nAnother useful change."),
    },
  )
  expect(result.changedPaths).toEqual(["notes/other.md"])
  expect(result.dropped?.map((entry) => entry.path).sort()).toEqual(paths)
})

test("#given D1 #when two notes point only to each other #then both original notes survive", async () => {
  const paths = ["reference/build.md", "reference/test.md"]
  const snapshot = async (phase: "before" | "after") =>
    Object.fromEntries(await Promise.all(paths.map(async (path) => [path, await fixture("D1", phase, path)])))
  const { result } = await dream(
    { ...(await snapshot("before")), "notes/other.md": note("Prior note.") },
    {
      ...(await snapshot("after")),
      "notes/other.md": note("Prior note.\nUseful change."),
    },
  )
  expect(result.changedPaths).toEqual(["notes/other.md"])
  expect(result.dropped?.map((entry) => entry.path).sort()).toEqual(paths)
})

test("#given link-only notes #when a note goes back #then a new chain without old lines or incoming links goes too", async () => {
  const { result } = await dream(
    {
      "reference/one.md": note("[[reference/two]]"),
      "reference/two.md": note("[[reference/three]]"),
      "reference/three.md": note("[four](four.md)"),
      "reference/four.md": note("[[reference/end]]"),
      "reference/end.md": note("Yes."),
      "reference/missing.md": note("Keep this card."),
      "reference/empty.md": note("# Heading only"),
    },
    {
      "reference/five.md": note("- [[reference/absent]]\n- [[reference/one.md#part|the start]]"),
      "reference/six.md": note("[[reference/five]]"),
      "reference/missing.md": note("# Index\n* [[reference/gone|gone]]\n* [empty](empty.md)"),
      "skills/build/SKILL.md": note("[[reference/gone]]"),
    },
  )
  expect(result.status).toBe("no_changes")
  expect(result.dropped?.map((entry) => entry.path).sort()).toEqual([
    "reference/five.md",
    "reference/missing.md",
    "reference/six.md",
    "skills/build/SKILL.md",
  ])
})

test("#given soul lines copied to reference #when removed locally #then even short instructions stay in place", async () => {
  const persona = "Keep answers concise."
  const identity = "I review releases."
  const boundary = "Never pay."
  const { result } = await dream(
    {
      "system/persona.md": note(persona + "\nReview the tests."),
      "system/identity.md": note(identity),
      "system/boundaries.md": note(boundary + "\nAlways ask before sending."),
      "system/other.md": note("Review every change."),
    },
    {
      "system/persona.md": note("Review the tests."),
      "system/identity.md": null,
      "system/boundaries.md": note("Always ask before sending."),
      "system/other.md": note("[[reference/details]]"),
      "reference/details.md": note([persona, identity, boundary, "Review every change."].join("\n")),
    },
  )
  expect(result.changedPaths).toEqual(["reference/details.md", "system/other.md"])
  expect(result.dropped?.map((entry) => entry.path).sort()).toEqual([
    "system/boundaries.md",
    "system/identity.md",
    "system/persona.md",
  ])
})

test("#given a repeated boundary #when one occurrence moves elsewhere #then the dream cannot remove it", async () => {
  const rule = "Ask before sending."
  const path = "system/boundaries.md"
  const { result } = await dream(
    { [path]: note("## Reviews\n" + rule + "\n## Reports\n" + rule) },
    { [path]: note("## Reviews\n" + rule + "\n## Reports"), "reference/reports.md": note(rule) },
  )
  expect(result.changedPaths).toEqual(["reference/reports.md"])
  expect(result.dropped).toEqual([{ path, reason: expect.stringMatching(/\b1 line\b/) }])
})
