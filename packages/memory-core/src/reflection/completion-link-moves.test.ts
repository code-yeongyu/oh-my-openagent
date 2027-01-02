import { afterEach, expect, test } from "bun:test"
import { land } from "./completion-dream.test-support"
import { cleanupLinkFixtures, commitAll, git, linkFixture, note, put, read } from "./completion-links.test-support"
import { validateCompletion } from "./completion-validation"

afterEach(cleanupLinkFixtures)

const card = "system/garden.md"
const log = "reference/harvest.md"
const passage = "## June picking\nTwo baskets of cherries.\nTwo baskets of cherries.\n"
const current = "Water the seedlings.\n"
const earlier = "May yielded three crates of beans.\n"

test("#given two guides already link to both notes #when their new directions are refused #then the passage stays where the guides point", async () => {
  const guide = "reference/guide.md"
  const map = "notes/map.md"
  const before = {
    [card]: note("Garden", current + passage),
    [log]: note("Harvest", earlier),
    [guide]: note("Guide", "June: [[system/garden]]. May: [[reference/harvest]].\n"),
    [map]: note("Map", "Read [June](../system/garden.md#june) and [May](../reference/harvest.md).\n"),
  }

  const result = await land(before, {
    [card]: note("Garden", current),
    [log]: note("Harvest", earlier + passage),
    [guide]: before[guide].replace("system/garden", "reference/harvest"),
    [map]: before[map].replace("system/garden", "reference/harvest"),
  })

  expect(result.dropped).toEqual(Object.keys(before).sort())
  for (const [path, bytes] of Object.entries(before)) expect(await result.text(path)).toBe(bytes)
})

test("#given one copy already in the log #when two more are split across two notes #then a restored guide does not imply a whole passage moved to the log", async () => {
  const guide = "reference/guide.md"
  const copy = "Two baskets of cherries.\n"
  const old = note("Guide", "Read [[system/garden]].\n")
  const result = await land(
    {
      [card]: note("Garden", current + copy + copy),
      [log]: note("Harvest", earlier + copy),
      [guide]: old,
    },
    {
      [card]: note("Garden", current),
      [log]: note("Harvest", earlier + copy + copy),
      "reference/other.md": note("Other", copy),
      [guide]: note("Guide", "Read [[reference/harvest]].\n"),
    },
  )

  expect(result.dropped).toEqual([guide])
  expect(await result.text(guide)).toBe(old)
  expect(await result.text(log)).toBe(note("Harvest", earlier + copy + copy))
})

test("#given a short moved note with a new description #when Git sees a deletion and addition #then old and new guides follow it and its relative link keeps its target", async () => {
  const old = "notes/packing.md"
  const next = "reference/camping.md"
  const body = "Pack [salt](list.md).\n"
  const guide = "notes/weekend.md"
  const extra = "notes/summer.md"
  const result = await land(
    {
      [old]: note("Salt", body),
      [guide]: note("Weekend", "Check [[notes/packing]].\n"),
      "notes/list.md": note("Food", "Pantry staples.\n"),
      "reference/list.md": note("Clothing", "Rain boots.\n"),
    },
    async (dir) => {
      await git(dir, "rm", "-q", old)
      await put(dir, next, note("Kitchen supplies for the spring trip to the campground at the lake", body))
      await put(dir, extra, note("Summer", "[[notes/packing#kit|Check]].\n"))
      await git(dir, "add", "-A")
      expect(await git(dir, "diff", "--cached", "-M", "--name-status")).toContain("D\t" + old)
    },
  )

  expect(result.dropped).toEqual([])
  await expect(result.text(old)).rejects.toMatchObject({ code: "ENOENT" })
  expect(await result.text(guide)).toContain("Check [[reference/camping]].")
  expect(await result.text(extra)).toContain("[[reference/camping#kit|Check]].")
  expect(await result.text(next)).toContain("Pack [salt](../notes/list.md).")
})

for (const kind of ["empty", "ambiguous", "partial"] as const) {
  test(`#given a replacement with ${kind} evidence #when replacing a note #then no new link target is guessed`, async () => {
    const line = "Get milk.\n"
    const body = kind === "empty" ? "\n" : line + line
    const tree = await linkFixture({
      "notes/old.md": note("List", body),
      "notes/index.md": note("Index", "[[notes/old|Groceries]]\n"),
    })
    await git(tree.dir, "rm", "-q", "notes/old.md")
    await put(tree.dir, "notes/new.md", note("List", kind === "partial" ? line : body))
    if (kind === "ambiguous") await put(tree.dir, "notes/other.md", note("List", body))
    await commitAll(tree.dir, "Replace the list")

    const result = await validateCompletion(tree, tree.baseSha, tree.exec)

    expect(result.status).toBe("valid")
    expect(await read(tree.dir, "notes/index.md")).toContain("\nGroceries\n")
  })
}
