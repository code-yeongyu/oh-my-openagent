import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFeatureContext } from "../src/kernel/context.ts"
import type { HostClient, ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { Registration } from "../src/kernel/micro-feature.ts"
import { createMemoryFeature, JsonlMemoryEngine, type MemoryPalaceResult, type MemoryReflectResult } from "../src/features/memory.ts"
import { isMemoryCoreAvailable, MemoryCoreEngine } from "../src/features/memory-core-engine.ts"
import { JsonlDepthAdapter, MemoryCoreDepthAdapter } from "../src/features/memory-depth.ts"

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

interface DreamOut {
  status: string
  summary?: string
  source?: string
  reason?: string
}

describe("memory depth (reflect/dream/palace)", () => {
  let agentDir = ""
  let projectDir = ""
  let savedAgentDir: string | undefined

  beforeEach(() => {
    savedAgentDir = process.env.OMO_CODING_AGENT_DIR
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-memory-depth-agent-"))
    projectDir = mkdtempSync(join(tmpdir(), "omo-port-memory-depth-project-"))
    process.env.OMO_CODING_AGENT_DIR = agentDir
  })

  afterEach(() => {
    if (savedAgentDir === undefined) delete process.env.OMO_CODING_AGENT_DIR
    else process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    rmSync(agentDir, { recursive: true, force: true })
    rmSync(projectDir, { recursive: true, force: true })
  })

  async function initFeature(engine?: JsonlMemoryEngine): Promise<Registration> {
    const composed = createFeatureContext({
      client: mockClient,
      directory: projectDir,
      env: { ...process.env, OMO_CODING_AGENT_DIR: agentDir },
    })
    const feature = createMemoryFeature(engine)
    return feature.init(composed.forFeature(feature))
  }

  async function rememberThree(reg: Registration, agent: string): Promise<void> {
    const remember = toolOf(reg, "memory_remember")
    await remember.execute({ text: "harbour lights at dusk", tags: ["travel"] }, toolCtx(agent))
    await remember.execute({ text: "harbour lights at dusk", tags: ["travel"] }, toolCtx(agent))
    await remember.execute({ text: "deploy checklist signed", tags: ["ops"] }, toolCtx(agent))
  }

  describe("#given jsonl engine injected into the feature (local fallback store)", () => {
    it("#when palace/reflect/dream tools run #then dedupe is real and a second reflect is a no-op", async () => {
      // given
      const reg = await initFeature(new JsonlMemoryEngine(agentDir))
      await rememberThree(reg, "atlas")
      // when
      const palaceBefore = (await toolOf(reg, "memory_palace").execute({}, toolCtx("atlas"))) as MemoryPalaceResult
      const first = (await toolOf(reg, "memory_reflect").execute({}, toolCtx("atlas"))) as MemoryReflectResult
      const listedAfterFirst = (await toolOf(reg, "memory_list").execute({}, toolCtx("atlas"))) as unknown[]
      const second = (await toolOf(reg, "memory_reflect").execute({}, toolCtx("atlas"))) as MemoryReflectResult
      const dream = (await toolOf(reg, "memory_dream").execute({}, toolCtx("atlas"))) as DreamOut
      const palaceAfter = (await toolOf(reg, "memory_palace").execute({}, toolCtx("atlas"))) as MemoryPalaceResult
      // then
      expect(palaceBefore.total).toBeGreaterThanOrEqual(3)
      expect(palaceBefore.rooms.length).toBeGreaterThanOrEqual(1)
      expect(palaceBefore.source).toBe("local-fallback")
      expect(first.source).toBe("local-fallback")
      expect(first.status).toBe("merged")
      expect(first.merged).toBeGreaterThanOrEqual(1)
      expect(listedAfterFirst.length).toBe(2)
      expect(second.source).toBe("local-fallback")
      expect(second.status).toBe("no_changes")
      expect(second.merged).toBe(0)
      expect(palaceAfter.total).toBe(2)
      expect(dream.source).toBe("local-fallback")
      expect((dream.summary ?? "").length).toBeGreaterThan(0)
      expect(dream.summary ?? "").toContain("synthetic-local")
    })

    it("#then claims the depth tools", async () => {
      // given
      const feature = createMemoryFeature(new JsonlMemoryEngine(agentDir))
      // when
      const claimed = feature.claims?.tools ?? []
      // then
      expect(claimed).toContain("memory_reflect")
      expect(claimed).toContain("memory_dream")
      expect(claimed).toContain("memory_palace")
    })
  })

  describe("#given the default feature (lazy core engine, core available in this workspace)", () => {
    it("#when palace/reflect/dream tools run #then palace reads the core store and every result carries a source", async () => {
      // given
      const gitProbe = spawnSync("git", ["--version"], { encoding: "utf8" })
      expect(gitProbe.status, `git unavailable: ${gitProbe.stderr ?? gitProbe.error?.message ?? "spawn failed"}`).toBe(0)
      expect(await isMemoryCoreAvailable()).toBe(true)
      const reg = await initFeature()
      await rememberThree(reg, "atlas")
      // when
      const palace = (await toolOf(reg, "memory_palace").execute({}, toolCtx("atlas"))) as MemoryPalaceResult
      const first = (await toolOf(reg, "memory_reflect").execute({}, toolCtx("atlas"))) as MemoryReflectResult
      const second = (await toolOf(reg, "memory_reflect").execute({}, toolCtx("atlas"))) as MemoryReflectResult
      const dream = (await toolOf(reg, "memory_dream").execute({}, toolCtx("atlas"))) as DreamOut
      // then
      expect(palace.total).toBeGreaterThanOrEqual(3)
      expect(palace.rooms.length).toBeGreaterThanOrEqual(1)
      expect(palace.source).toBe("core")
      expect(["merged", "no_changes", "unavailable"]).toContain(first.status)
      expect(first.source).toBeDefined()
      if (first.source === "local-fallback") {
        expect(first.status).toBe("merged")
        expect(first.merged).toBeGreaterThanOrEqual(1)
        expect(second.status).toBe("no_changes")
        expect(second.merged).toBe(0)
      } else {
        // core deterministic producer: dedupe integrated through core validation
        expect(first.source).toBe("core")
        expect(first.status).toBe("merged")
        expect(first.merged).toBeGreaterThanOrEqual(1)
        expect(second.status).toBe("no_changes")
        expect(second.merged).toBe(0)
      }
      expect(dream.source).toBeDefined()
      expect((dream.summary ?? "").length).toBeGreaterThan(0)
    }, 30_000)
  })

  describe("#given the depth adapters directly", () => {
    it("#then MemoryCoreDepthAdapter palace+reflect+dream are core-backed (producers merged through core)", async () => {
      // given
      const gitProbe = spawnSync("git", ["--version"], { encoding: "utf8" })
      expect(gitProbe.status, `git unavailable: ${gitProbe.stderr ?? gitProbe.error?.message ?? "spawn failed"}`).toBe(0)
      expect(await isMemoryCoreAvailable()).toBe(true)
      const engine = new MemoryCoreEngine(agentDir)
      await engine.remember("sisyphus", "harbour lights at dusk", ["travel"])
      await engine.remember("sisyphus", "harbour lights at dusk", ["travel"])
      await engine.remember("sisyphus", "deploy checklist signed", ["ops"])
      const adapter = new MemoryCoreDepthAdapter(agentDir)
      // when
      const palace = await adapter.palace("sisyphus")
      const first = await adapter.reflect("sisyphus")
      const second = await adapter.reflect("sisyphus")
      const dream = await adapter.dream("sisyphus")
      const listed = await engine.list("sisyphus")
      // then: palace reads the core tree; reflect runs the deterministic core
      // producer (worktree -> validateCompletion -> integrate auto-merge), so the
      // duplicate is gone from the PARENT repo (3 -> 2) and a second reflect is
      // no_changes. Dream still refuses honestly (no exported runner).
      expect(palace.source).toBe("core")
      expect(palace.total).toBeGreaterThanOrEqual(3)
      expect(palace.rooms.length).toBeGreaterThanOrEqual(1)
      expect(first.status).toBe("merged")
      expect(first.merged).toBe(1)
      expect(first.source).toBe("core")
      expect(second.status).toBe("no_changes")
      expect(second.merged).toBe(0)
      expect(listed.length).toBe(2)
      expect(dream.status).toBe("merged")
      expect(dream.source).toBe("core")
      expect(dream.summary ?? "").toContain("harbour lights")
      expect(dream.reason ?? "").toContain("budget=")
      const palaceAfterDream = await adapter.palace("sisyphus")
      expect(palaceAfterDream.rooms.map((r) => r.name)).toContain("system")
    }, 30_000)

    it("#then JsonlDepthAdapter over a JsonlMemoryEngine dedupes, groups and summarizes locally", async () => {
      // given
      const engine = new JsonlMemoryEngine(agentDir)
      await engine.remember("atlas", "harbour lights at dusk", ["travel"])
      await engine.remember("atlas", "harbour lights at dusk", ["travel"])
      await engine.remember("atlas", "deploy checklist signed", ["ops"])
      const adapter = new JsonlDepthAdapter(agentDir)
      // when
      const first = await adapter.reflect("atlas")
      const second = await adapter.reflect("atlas")
      const palace = await adapter.palace("atlas")
      const dream = await adapter.dream("atlas")
      // then
      expect(first).toMatchObject({ status: "merged", merged: 1, source: "local-fallback" })
      expect(second).toMatchObject({ status: "no_changes", merged: 0, source: "local-fallback" })
      expect(palace.total).toBe(2)
      expect(palace.rooms.length).toBeGreaterThanOrEqual(1)
      expect(palace.rooms.find((r) => r.name === "travel")?.count).toBe(1)
      expect(dream.source).toBe("local-fallback")
      expect(dream.summary ?? "").toContain("synthetic-local")
      expect(dream.status).toBe("synthetic-local")
    })
  })
})
