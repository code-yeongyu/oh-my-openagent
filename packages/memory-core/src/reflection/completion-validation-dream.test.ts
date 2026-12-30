import { afterEach, expect, test } from "bun:test"
import { join } from "node:path"
import { renderMemoryFile } from "../memfs/frontmatter"
import { cleanupLinkFixtures, commitAll, git, linkFixture, put, read } from "./completion-links.test-support"
import { validateCompletion } from "./completion-validation"

afterEach(cleanupLinkFixtures)

const note = (body: string, description = "Test note") => renderMemoryFile({ description }, body + "\n")
const fixture = (name: string, phase: "before" | "after", path: string) =>
  read(join(import.meta.dir, "__fixtures__", "lossy-dream", name, phase), path)

async function dream(before: Record<string, string>, edits: Record<string, string | null>) {
  const tree = await linkFixture(before)
  for (const [path, value] of Object.entries(edits)) {
    if (value === null) await git(tree.dir, "rm", "-q", "--", path)
    else await put(tree.dir, path, value)
  }
  await commitAll(tree.dir, "chore(dream): moved all details and forgot only what the user requested")
  const result = await validateCompletion(tree, tree.baseSha, tree.exec, { kind: "dream" })
  if (result.status !== "valid") throw new Error(JSON.stringify(result))
  for (const { path } of result.dropped ?? []) {
    if (path in before) expect(await read(tree.dir, path)).toBe(before[path])
    else expect(await git(tree.dir, "ls-files", "--", path)).toBe("")
  }
  return { tree, result }
}

test("#given D2 #when the claimed destination lacks 60 lines #then restore the card and keep the new note", async () => {
  const card = "people/partner.md"
  const destination = "reference/releases.md"
  const { result } = await dream(
    { [card]: await fixture("D2", "before", card) },
    {
      [card]: await fixture("D2", "after", card),
      [destination]: await fixture("D2", "after", destination),
    },
  )
  expect(result.changedPaths).toEqual([destination])
  expect(result.dropped).toEqual([{ path: card, reason: expect.stringMatching(/\b60 lines\b/) }])
})

test("#given a move to reference and a link update #when one separate line vanishes #then only its source is restored", async () => {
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
      "system/links.md": note("Check the release checklist [[reference/move.md#start]] before merging."),
      "system/edit.md": note("Keep the short description.\n# 123456789012", "123456789012"),
    },
  )
  expect(result.dropped).toEqual([{ path: "system/edit.md", reason: expect.stringMatching(/\b1 line\b/) }])
  expect(result.changedPaths).toEqual(["reference/move.md", "system/links.md"])
})

test("#given forgotten notes and old facts #when a dream also deletes protected notes #then only the facts and forgotten notes disappear", async () => {
  const facts = "notes/facts/2025-01.md"
  const forgotten = "notes/temporary.md"
  const archive = "- 2025-01 (notes/facts/2025-01.md): released the package."
  const lost = ["people/partner.md", "reference/guide.md", "system/preferences.md"]
  const { tree, result } = await dream(
    {
      [facts]: note("The package was released in January after review."),
      [forgotten]: note("The user asked to forget this detail."),
      "skills/build/SKILL.md": note("Run the tests after publishing."),
      ...Object.fromEntries(lost.map((path) => [path, note("Keep the details from " + path)])),
    },
    {
      [facts]: null,
      [forgotten]: null,
      "ARCHIVE.md": archive + "\n",
      "skills/build/SKILL.md": note("Run the tests before publishing."),
      ...Object.fromEntries(lost.map((path) => [path, null])),
    },
  )
  expect(result.dropped?.map((entry) => entry.path).sort()).toEqual(lost)
  expect(result.changedPaths).toEqual(["ARCHIVE.md", facts, forgotten, "skills/build/SKILL.md"])
  expect(await read(tree.dir, "ARCHIVE.md")).toBe(archive + "\n")
})

test("#given a chain of moves #when each destination is itself restored #then none of the earlier notes lose text", async () => {
  const paths = ["a", "b", "c", "d", "e"].map((id) => "system/" + id + ".md")
  const before = Object.fromEntries(paths.map((path) => [path, note("Original line from " + path)]))
  const { result } = await dream(before, {
    ...Object.fromEntries(paths.map((path, i) => [path, i === 0 ? null : before[paths[i - 1]!]!])),
    "notes/other.md": note("Another useful change."),
  })
  expect(result.changedPaths).toEqual(["notes/other.md"])
  expect(result.dropped?.map((entry) => entry.path).sort()).toEqual(paths)
})
