import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFeatureContext } from "../src/kernel/context.ts"
import type { HostClient, ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { Registration } from "../src/kernel/micro-feature.ts"
import { createMemoryFeature, JsonlMemoryEngine } from "../src/features/memory.ts"

const mockClient: HostClient = {
  session: {
    prompt: async () => undefined,
    promptAsync: async () => undefined,
    messages: async () => undefined,
    abort: async () => undefined,
  },
}

type HookFn = (input: unknown, output: unknown) => Promise<unknown>

function toolOf(reg: Registration, name: string): V1ToolDefinition {
  const tool = reg.tools?.[name]
  if (!tool) throw new Error(`missing tool ${name}`)
  return tool as V1ToolDefinition
}

function hookOf(reg: Registration, slot: string): HookFn {
  const entry = reg.hooks?.find((h) => h.slot === slot)
  if (!entry) throw new Error(`missing hook ${slot}`)
  return entry.handler as HookFn
}

function toolCtx(agent: string, sessionID = "session-1"): ToolContext {
  return { sessionID, agent, ask: async () => undefined, abort: () => {} }
}

interface OutMessage {
  parts?: Array<{ type?: string; text?: string }>
}

function pinTexts(output: { messages: OutMessage[] }): string[] {
  return output.messages
    .flatMap((m) => m.parts ?? [])
    .map((p) => p.text ?? "")
    .filter((t) => t.includes("<memory-pin>"))
}

describe("memory microlith", () => {
  let agentDir = ""
  let projectDir = ""
  let savedAgentDir: string | undefined

  beforeEach(() => {
    savedAgentDir = process.env.OMO_CODING_AGENT_DIR
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-memory-agent-"))
    projectDir = mkdtempSync(join(tmpdir(), "omo-port-memory-project-"))
    process.env.OMO_CODING_AGENT_DIR = agentDir
  })

  afterEach(() => {
    if (savedAgentDir === undefined) delete process.env.OMO_CODING_AGENT_DIR
    else process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    rmSync(agentDir, { recursive: true, force: true })
    rmSync(projectDir, { recursive: true, force: true })
  })

  async function initMemory(): Promise<Registration> {
    const composed = createFeatureContext({
      client: mockClient,
      directory: projectDir,
      env: { ...process.env, OMO_CODING_AGENT_DIR: agentDir },
    })
    const feature = createMemoryFeature()
    return feature.init(composed.forFeature(feature))
  }

  describe("#given a tmp agent dir", () => {
    it("#then remembers and finds the record by token overlap", async () => {
      // given
      const reg = await initMemory()
      // when
      const remembered = await toolOf(reg, "memory_remember").execute(
        { text: "the quick brown fox jumps over", tags: ["animals"] },
        toolCtx("sisyphus"),
      )
      const hitsRaw = await toolOf(reg, "memory_search").execute({ query: "quick fox" }, toolCtx("sisyphus"))
      const otherRaw = await toolOf(reg, "memory_search").execute({ query: "quick fox" }, toolCtx("default"))
      // then
      const rememberedId = (remembered as { id?: string }).id
      expect(typeof rememberedId).toBe("string")
      expect((rememberedId ?? "").length).toBeGreaterThan(0)
      const rows = hitsRaw as Array<{ id: string; text: string; score: number }>
      expect(rows.length).toBe(1)
      expect(rows[0]?.text).toContain("quick brown fox")
      expect(rows[0]?.score).toBeGreaterThan(0)
      expect(rows[0]?.id ?? "").toBe(rememberedId ?? "")
      expect((otherRaw as unknown[]).length).toBe(0)
    })

    it("#then lists and recalls stored records", async () => {
      // given
      const reg = await initMemory()
      // when
      const remembered = await toolOf(reg, "memory_remember").execute(
        { text: "launch checklist v2", tags: ["ops"] },
        toolCtx("atlas"),
      )
      const id = (remembered as { id: string }).id
      const listedRaw = await toolOf(reg, "memory_list").execute({}, toolCtx("atlas"))
      const recalledRaw = await toolOf(reg, "memory_recall").execute({ id }, toolCtx("atlas"))
      // then
      const listed = listedRaw as Array<{ id: string; text: string }>
      const recalled = recalledRaw as { id: string; text: string } | null
      expect(listed.length).toBe(1)
      expect(listed[0]?.text).toBe("launch checklist v2")
      expect(recalled?.id).toBe(id)
      expect(recalled?.text).toBe("launch checklist v2")
    })

    it("#then appends the memory pin only once per session", async () => {
      // given
      const reg = await initMemory()
      await toolOf(reg, "memory_remember").execute(
        { text: "remember the launch checklist" },
        toolCtx("sisyphus", "session-1"),
      )
      const hook = hookOf(reg, "request.context.messages")
      const first = { messages: [{ parts: [{ type: "text", text: "hello" }] }] }
      const second = { messages: [{ parts: [{ type: "text", text: "hello again" }] }] }
      const other = { messages: [{ parts: [{ type: "text", text: "other session" }] }] }
      // when
      await hook({ sessionID: "session-1" }, first)
      await hook({ sessionID: "session-1" }, second)
      await hook({ sessionID: "session-2" }, other)
      // then
      expect(pinTexts(first).length).toBe(1)
      expect(pinTexts(first)[0] ?? "").toContain("remember the launch checklist")
      expect(pinTexts(second).length).toBe(0)
      expect(pinTexts(other).length).toBe(1)
    })

    it("#then caps search results at the requested limit", async () => {
      // given
      const reg = await initMemory()
      const remember = toolOf(reg, "memory_remember")
      await remember.execute({ text: "alpha first note" }, toolCtx("atlas"))
      await remember.execute({ text: "alpha second note" }, toolCtx("atlas"))
      await remember.execute({ text: "alpha third note" }, toolCtx("atlas"))
      // when
      const limitedRaw = await toolOf(reg, "memory_search").execute({ query: "alpha", limit: 2 }, toolCtx("atlas"))
      const allRaw = await toolOf(reg, "memory_search").execute({ query: "alpha", limit: 999 }, toolCtx("atlas"))
      // then
      expect((limitedRaw as unknown[]).length).toBe(2)
      expect((allRaw as unknown[]).length).toBe(3)
    })
  })

  describe("#given the jsonl engine directly", () => {
    it("#then stores JSONL under memory/agents/<agentID>/memories.jsonl", async () => {
      // given
      const engine = new JsonlMemoryEngine(agentDir)
      // when
      await engine.remember("sisyphus", "engine level note")
      // then
      expect(existsSync(join(agentDir, "memory", "agents", "sisyphus", "memories.jsonl"))).toBe(true)
      const hits = await engine.search("sisyphus", "engine note")
      expect(hits.length).toBe(1)
      expect(hits[0]?.text).toBe("engine level note")
    })
  })
})
