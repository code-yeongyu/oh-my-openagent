import { expect, test } from "bun:test"
import { MemoryBlockCache } from "./cache"
import { memory, repoWith } from "./compile.test-support"

test("shared and persisted caches separate positive triggers and reuse the default for zero", async () => {
  const body = "A body present only in full projections.\n".repeat(10).trimEnd()
  const { repo } = await repoWith([{ relativePath: "system/optional/detail.md", content: memory("Detail", body) }])
  const revision = await repo.head()
  const agent = { agentId: "fixture-agent" }
  const low = { ...agent, optionalSystemMaxBytes: 1 }
  const high = { ...agent, optionalSystemMaxBytes: 1_000_000 }
  const storeOptions = { store: () => import("./block-persist"), storeBudgetMs: 5_000 }
  const writer = new MemoryBlockCache(storeOptions)
  try {
    for (const [options, resident] of [[low, false], [high, true], [agent, true]] as const) {
      const block = await writer.compile(repo, "shared", options, revision)
      expect(block.includes(body)).toBe(resident)
    }
  } finally {
    await writer.settled()
  }

  repo.lsTree = async () => { throw new Error("expected to reuse the persisted block without git reads") }
  for (const [options, resident] of [[{ ...agent, optionalSystemMaxBytes: 0 }, true], [low, false], [high, true]] as const) {
    const reader = new MemoryBlockCache(storeOptions)
    const { block, optionalRefs } = await reader.compileWithExpiries(repo, "shared", options, revision)
    expect(block.includes(body)).toBe(resident)
    expect(optionalRefs ?? []).toHaveLength(resident ? 0 : 1)
    if (!resident) expect(block).toContain(`"file_path":"${optionalRefs?.[0]}"`)
  }
})
