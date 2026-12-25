import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFeatureContext } from "../src/kernel/context.ts"
import type { HostClient, ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { Registration } from "../src/kernel/micro-feature.ts"
import { createMemoryFeature } from "../src/features/memory.ts"
import { isMemoryCoreAvailable, MemoryCoreEngine } from "../src/features/memory-core-engine.ts"

const mockClient: HostClient = {
  session: {
    prompt: async () => undefined,
    promptAsync: async () => undefined,
    messages: async () => undefined,
    abort: async () => undefined,
  },
}

function toolOf(reg: Registration, name: string): V1ToolDefinition {
  const tool = reg.tools?.[name]
  if (!tool) throw new Error(`missing tool ${name}`)
  return tool as V1ToolDefinition
}

function toolCtx(agent: string, sessionID = "session-1"): ToolContext {
  return { sessionID, agent, ask: async () => undefined, abort: () => {} }
}

describe("memory-core wiring", () => {
  let agentDir = ""
  let projectDir = ""
  let savedAgentDir: string | undefined

  beforeEach(() => {
    savedAgentDir = process.env.OMO_CODING_AGENT_DIR
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-memorycore-agent-"))
    projectDir = mkdtempSync(join(tmpdir(), "omo-port-memorycore-project-"))
    process.env.OMO_CODING_AGENT_DIR = agentDir
  })

  afterEach(() => {
    if (savedAgentDir === undefined) delete process.env.OMO_CODING_AGENT_DIR
    else process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    rmSync(agentDir, { recursive: true, force: true })
    rmSync(projectDir, { recursive: true, force: true })
  })

  describe("#given git and a tmp agent dir", () => {
    it("#then MemoryCoreEngine round-trips through a real git repo", async () => {
      // given
      const gitProbe = spawnSync("git", ["--version"], { encoding: "utf8" })
      expect(gitProbe.status, `git unavailable: ${gitProbe.stderr ?? gitProbe.error?.message ?? "spawn failed"}`).toBe(0)
      const engine = new MemoryCoreEngine(agentDir)
      // when
      const { id } = await engine.remember("sisyphus", "the quick brown fox wire test", ["animals"])
      const hits = await engine.search("sisyphus", "quick fox")
      const listed = await engine.list("sisyphus")
      const recalled = await engine.recall("sisyphus", id)
      const otherAgentHits = await engine.search("default", "quick fox")
      // then
      expect(await isMemoryCoreAvailable()).toBe(true)
      expect(existsSync(join(agentDir, "memory", "agents", "sisyphus", "repo", ".git"))).toBe(true)
      expect(hits.length).toBe(1)
      expect(hits[0]?.id).toBe(id)
      expect(hits[0]?.text).toContain("quick brown fox")
      expect(hits[0]?.tags).toContain("animals")
      expect(hits[0]?.score).toBeGreaterThan(0)
      expect(listed.length).toBe(1)
      expect(listed[0]?.text).toBe("the quick brown fox wire test")
      expect(recalled?.id).toBe(id)
      expect(recalled?.text).toBe("the quick brown fox wire test")
      expect(otherAgentHits.length).toBe(0)
    })

    it("#then createMemoryFeature tools remember and search end to end", async () => {
      // given
      const composed = createFeatureContext({
        client: mockClient,
        directory: projectDir,
        env: { ...process.env, OMO_CODING_AGENT_DIR: agentDir },
      })
      const feature = createMemoryFeature()
      const reg = await feature.init(composed.forFeature(feature))
      // when
      const remembered = await toolOf(reg, "memory_remember").execute(
        { text: "brave new harbour lights", tags: ["travel"] },
        toolCtx("atlas"),
      )
      const hitsRaw = await toolOf(reg, "memory_search").execute({ query: "harbour lights" }, toolCtx("atlas"))
      const listedRaw = await toolOf(reg, "memory_list").execute({}, toolCtx("atlas"))
      // then
      const rememberedId = (remembered as { id?: string }).id
      expect(typeof rememberedId).toBe("string")
      expect((rememberedId ?? "").length).toBeGreaterThan(0)
      const rows = hitsRaw as Array<{ id: string; text: string; score: number }>
      expect(rows.length).toBe(1)
      expect(rows[0]?.id).toBe(rememberedId ?? "")
      expect(rows[0]?.text).toContain("harbour lights")
      expect((listedRaw as Array<{ id: string }>).length).toBe(1)
    })
  })
})
