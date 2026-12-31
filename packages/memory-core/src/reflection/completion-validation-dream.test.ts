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
    if (path in before) {
      const restored = await tree.exec.run(["cat-file", "blob", result.tipSha + ":" + path], {
        cwd: tree.dir,
        timeoutMs: 30_000,
      })
      expect(restored.code).toBe(0)
      expect(restored.stdout).toBe(before[path])
    } else expect(await git(tree.dir, "ls-tree", result.tipSha, "--", path)).toBe("")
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
      "system/links.md": note("Check the release checklist [[reference/move.md#start]] before merging."),
      "system/edit.md": note("Keep the short description.\n# 123456789012", "123456789012"),
    },
  )
  expect(result.dropped).toEqual([{ path: "system/edit.md", reason: expect.stringMatching(/\b2 lines\b/) }])
  expect(result.changedPaths).toEqual(["reference/move.md", "system/links.md"])
})

test("#given forgotten notes and old facts #when a dream also deletes protected notes #then only a clean proposal can remove text", async () => {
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
  const clean = await dream(before, edits)
  expect(clean.result.dropped).toBeUndefined()
  expect(clean.result.changedPaths).toEqual(["ARCHIVE.md", facts, forgotten, "skills/build/SKILL.md"])
  expect(await read(clean.tree.dir, "ARCHIVE.md")).toBe(archive + "\n")

  const { tree, result } = await dream(before, { ...edits, ...Object.fromEntries(lost.map((path) => [path, null])) })
  expect(result.dropped?.map((entry) => entry.path).sort()).toEqual(Object.keys(before).sort())
  expect(result.changedPaths).toEqual(["ARCHIVE.md"])
  expect(await read(tree.dir, "ARCHIVE.md")).toBe(archive + "\n")
})

test("#given a chain of moves #when each destination is itself restored #then none of the earlier notes lose text", async () => {
  const paths = ["a", "b", "c", "d", "e"].map((id) => "system/" + id + ".md")
  const before = Object.fromEntries(paths.map((path) => [path, note("Original line from " + path)]))
  const { result } = await dream(before, {
    ...Object.fromEntries(paths.map((path, i) => [path, Object.values(before)[i - 1] ?? null])),
    "notes/other.md": note("Another useful change."),
  })
  expect(result.changedPaths).toEqual(["notes/other.md"])
  expect(result.dropped?.map((entry) => entry.path).sort()).toEqual(paths)
})

test("#given D1 #when two notes point only to each other #then both original notes survive", async () => {
  const paths = ["reference/build.md", "reference/test.md"]
  const snapshot = async (phase: "before" | "after") =>
    Object.fromEntries(await Promise.all(paths.map(async (path) => [path, await fixture("D1", phase, path)])))
  const { result } = await dream(await snapshot("before"), {
    ...(await snapshot("after")),
    "notes/other.md": note("Useful change."),
  })
  expect(result.changedPaths).toEqual(["notes/other.md"])
  expect(result.dropped?.map((entry) => entry.path).sort()).toEqual(paths)
})

test("#given link-only notes #when one branch reaches text within five hops #then only missing and deeper chains are dropped", async () => {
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
  expect(result.changedPaths).toEqual(["reference/five.md", "skills/build/SKILL.md"])
  expect(result.dropped?.map((entry) => entry.path).sort()).toEqual(["reference/missing.md", "reference/six.md"])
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
