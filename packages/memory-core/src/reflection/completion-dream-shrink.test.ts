import { afterEach, expect, test } from "bun:test"
import { land, note } from "./completion-dream.test-support"
import { cleanupLinkFixtures } from "./completion-links.test-support"

afterEach(cleanupLinkFixtures)

function lines(name: string, length: number) {
  return Array.from({ length }, (_, i) => `Keep ${name} record number ${i}.`)
}

const body = (records: string[]) => note(records.join("\n"))

test("#given condensed notes #when a dream loses at least ten lines and a majority #then only those reference notes return", async () => {
  const before: Record<string, string> = {}
  const edits: Record<string, string> = {}
  for (const [path, count, removed] of [
    ["reference/majority.md", 20, 12],
    ["reference/nine.md", 15, 9],
    ["reference/forty-percent.md", 30, 12],
    ["reference/half.md", 20, 10],
    ["reference/ten.md", 18, 10],
    ["reference/moved.md", 20, 12],
    ["notes/facts/2025-01.md", 20, 12],
    ["skills/build/SKILL.md", 20, 12],
  ] as const) {
    const records = lines(path, count)
    before[path] = body(records)
    edits[path] = body(records.slice(removed))
    if (path === "reference/moved.md") edits["notes/details.md"] = body(records.slice(0, removed))
  }
  const result = await land(before, edits)
  const restored = ["reference/majority.md", "reference/ten.md"]
  for (const [path, text] of Object.entries(edits)) {
    expect(await result.text(path)).toBe(restored.includes(path) ? before[path] : text)
  }
  expect(result.dropped).toEqual(restored)
})

test("#given a move from a skill #when a large reference cut is restored #then the moved step survives too", async () => {
  const source = "skills/build/SKILL.md"
  const target = "reference/project.md"
  const step = "Run the tests before publishing."
  const records = lines("release", 20)
  const before = { [source]: note(step + "\nCheck the result."), [target]: body(records) }
  const result = await land(before, {
    [source]: note("Check the result."),
    [target]: body([...records.slice(12), step]),
  })
  expect(await result.text(source)).toBe(before[source])
  expect(await result.text(target)).toBe(before[target])
  expect(result.dropped).toEqual([target, source])
})
