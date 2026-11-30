import { expect, test } from "bun:test"
import { compileMemoryBlock, compileMemoryBlockWithReads, readOptionalProjection } from "./compile"
import { memory, repoWith } from "./compile.test-support"

const agent = { agentId: "fixture-agent" }

test("only a strictly exceeded whole-block UTF-8 trigger removes explicitly optional bodies", async () => {
  const optional = "資料🪴".repeat(30)
  const { repo } = await repoWith([
    { relativePath: "system/persona.md", content: memory("Persona", "I keep agreements.") },
    { relativePath: "system/identity.md", content: memory("Identity", "My name is A.") },
    { relativePath: "system/agreements.md", content: memory("Agreements", "- [global] Keep receipts.") },
    { relativePath: "system/human.md", content: memory("Human", "Literal </optional> in a human note.") },
    { relativePath: "system/optional.md", content: memory("Not in the directory", "Keep this sibling.") },
    { relativePath: "system/optional-other/a.md", content: memory("Similar prefix", "Keep this subtree.") },
    { relativePath: "system/optional/topic/a.md", content: memory("Index password=fictional", optional) },
    { relativePath: "system/optional/tip.md", content: memory("Short optional", "Save me inline.") },
    { relativePath: "reference/other.md", content: memory("External", "Only my name is projected.") },
  ])
  const full = await compileMemoryBlock(repo, agent)
  const bytes = Buffer.byteLength(full)
  expect(full).toContain(`\n      ${optional}\n`)
  expect(full).toContain("$MEMORY_DIR/system/optional/topic/a.md")
  expect(full).toContain("<description>Index ***</description>")

  for (const optionalSystemMaxBytes of [0, bytes, bytes + 1]) {
    expect(await compileMemoryBlock(repo, { ...agent, optionalSystemMaxBytes })).toBe(full)
  }
  for (const optionalSystemMaxBytes of [bytes - 1, 1]) {
    const folded = await compileMemoryBlock(repo, { ...agent, optionalSystemMaxBytes })
    const call = folded.split("\n").find(line => line.includes("<memory_read>"))
    expect(call).toBeDefined()
    expect(folded.replace(call ?? "", `      ${optional}`)).toBe(full)
  }
})

test("optional locators expire at the pinned instant but stay in the revision's expiry metadata", async () => {
  const path = "system/optional/temporary.md"
  const instant = Date.UTC(2026, 10, 30)
  const detail = "Temporary detail. ".repeat(20)
  const { repo } = await repoWith([{
    relativePath: path,
    content: `---\ndescription: Until Monday\nexpires: 2026-11-30\n---\n${detail}password=fictional`,
  }])
  const head = await repo.head()
  const options = { ...agent, optionalSystemMaxBytes: 1 }
  const before = await compileMemoryBlockWithReads(repo, head, options, instant - 1)
  const after = await compileMemoryBlockWithReads(repo, head, options, instant)

  expect(before.block).toContain(`$MEMORY_DIR/${path}`)
  expect(before.block).not.toContain("Temporary detail")
  expect(after.block).not.toContain(path)
  expect(before.optionalRefs).toHaveLength(1)
  const ref = before.optionalRefs?.[0]
  if (!ref || !head) throw new Error("missing committed reference")
  expect(await readOptionalProjection(repo, head, instant - 1, ref)).toBe(`${detail}***`)
  expect(await readOptionalProjection(repo, head, instant, ref)).toBeUndefined()
  expect(after.optionalRefs ?? []).toHaveLength(0)
  for (const result of [before, after]) expect(result.expiries).toEqual([{ path, expiresAtMs: instant }])
})
