import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isMemoryCoreAvailable, MemoryCoreEngine } from "../src/features/memory-core-engine.ts"
import { MemoryCoreDepthAdapter, type MemoryGenerateTextFn } from "../src/features/memory-depth.ts"

const PATTERN_LINE = "Pattern across notes: prefers short checklists in every context."

interface GenerateCapture {
  prompt?: string
}

function fakeGenerate(capture: GenerateCapture): MemoryGenerateTextFn {
  return async (input: string | { prompt: string; system?: string }) => {
    capture.prompt = typeof input === "string" ? input : input.prompt
    // Deliberately no frontmatter: the adapter must prepend one.
    return `# Learned\n\n- ${PATTERN_LINE}\n`
  }
}

describe("memory semantic dream (generate-text producer)", () => {
  let agentDir = ""
  let savedAgentDir: string | undefined
  let savedTarget: string | undefined

  beforeEach(() => {
    savedAgentDir = process.env.OMO_CODING_AGENT_DIR
    savedTarget = process.env.OMO_PORT_DREAM_TARGET_TOKENS
    delete process.env.OMO_PORT_DREAM_TARGET_TOKENS
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-semantic-dream-agent-"))
    process.env.OMO_CODING_AGENT_DIR = agentDir
  })

  afterEach(() => {
    if (savedAgentDir === undefined) delete process.env.OMO_CODING_AGENT_DIR
    else process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    if (savedTarget === undefined) delete process.env.OMO_PORT_DREAM_TARGET_TOKENS
    else process.env.OMO_PORT_DREAM_TARGET_TOKENS = savedTarget
    rmSync(agentDir, { recursive: true, force: true })
  })

  function expectCoreAvailable(): void {
    const gitProbe = spawnSync("git", ["--version"], { encoding: "utf8" })
    expect(gitProbe.status, `git unavailable: ${gitProbe.stderr ?? gitProbe.error?.message ?? "spawn failed"}`).toBe(0)
  }

  async function rememberPatternNotes(engine: MemoryCoreEngine, agent: string): Promise<void> {
    await engine.remember(agent, "user prefers short checklists for harbour walks at dusk", ["travel"])
    await engine.remember(agent, "user prefers short checklists for deploy reviews on Fridays", ["ops"])
    await engine.remember(agent, "harbour lights at dusk make short checklists easier to scan", ["travel"])
  }

  async function parentLearnedPath(agent: string): Promise<string> {
    const mod = (await import("@oh-my-opencode/memory-core")) as unknown as {
      buildIdentityPaths?: (memoryRoot: string, id: string) => { repo: string }
    }
    if (typeof mod.buildIdentityPaths !== "function") throw new Error("buildIdentityPaths not exported by memory-core")
    return join(mod.buildIdentityPaths(join(agentDir, "memory"), agent).repo, "system", "learned.md")
  }

  async function readParentLearned(agent: string): Promise<string | null> {
    const path = await parentLearnedPath(agent)
    return existsSync(path) ? readFileSync(path, "utf8") : null
  }

  describe("#given a committed core repo with three notes sharing a pattern", () => {
    it("#when dream runs with opts.generateText #then the synthesized doc merges into system/learned.md", async () => {
      // given
      expectCoreAvailable()
      expect(await isMemoryCoreAvailable()).toBe(true)
      const engine = new MemoryCoreEngine(agentDir)
      await rememberPatternNotes(engine, "atlas")
      const capture: GenerateCapture = {}
      const adapter = new MemoryCoreDepthAdapter(agentDir, { generateText: fakeGenerate(capture) })
      // when
      const dream = await adapter.dream("atlas")
      const learned = await readParentLearned("atlas")
      // then
      expect(dream.status).toBe("merged")
      expect(dream.source).toBe("core")
      expect(dream.reason ?? "").toContain("semantic dream via generate")
      expect(dream.reason ?? "").toContain("budget=valid")
      expect(dream.summary ?? "").toContain(PATTERN_LINE)
      expect(capture.prompt ?? "").toContain("user prefers short checklists for harbour walks at dusk")
      expect(capture.prompt ?? "").toContain("user prefers short checklists for deploy reviews on Fridays")
      expect(capture.prompt ?? "").toContain("Current system/learned.md")
      expect(capture.prompt ?? "").toContain("32000 characters")
      expect(learned ?? "").toContain("description: Dream synthesis")
      expect(learned ?? "").toContain(PATTERN_LINE)
    }, 30_000)

    it("#when dream runs with a services map generate-text entry #then the synthesized doc merges", async () => {
      // given
      expectCoreAvailable()
      expect(await isMemoryCoreAvailable()).toBe(true)
      const engine = new MemoryCoreEngine(agentDir)
      await rememberPatternNotes(engine, "atlas")
      const capture: GenerateCapture = {}
      // Host shape: ctx.experimental.generate-like object carrying .text.
      const services = new Map<string, unknown>([["generate-text", { text: fakeGenerate(capture) }]])
      const adapter = new MemoryCoreDepthAdapter(agentDir, services)
      // when
      const dream = await adapter.dream("atlas")
      const learned = await readParentLearned("atlas")
      // then
      expect(dream.status).toBe("merged")
      expect(dream.source).toBe("core")
      expect(dream.reason ?? "").toContain("semantic dream via generate")
      expect(learned ?? "").toContain(PATTERN_LINE)
    }, 30_000)

    it("#when generate throws #then deterministic synthesis merges instead", async () => {
      // given
      expectCoreAvailable()
      expect(await isMemoryCoreAvailable()).toBe(true)
      const engine = new MemoryCoreEngine(agentDir)
      await rememberPatternNotes(engine, "atlas")
      const throwing: MemoryGenerateTextFn = async () => {
        throw new Error("model down")
      }
      const adapter = new MemoryCoreDepthAdapter(agentDir, { generateText: throwing })
      // when
      const dream = await adapter.dream("atlas")
      const learned = await readParentLearned("atlas")
      // then
      expect(dream.status).toBe("merged")
      expect(dream.source).toBe("core")
      expect(dream.reason ?? "").toContain("deterministic synthesis")
      expect(learned ?? "").toContain("Dream synthesis (deterministic producer)")
      expect(learned ?? "").toContain("prefers short checklists for harbour walks")
      expect(learned ?? "").not.toContain(PATTERN_LINE)
    }, 30_000)
  })

  describe("#given a dream target of one token", () => {
    it("#when dream runs #then budget_not_met discards the worktree and the parent learned.md is untouched", async () => {
      // given
      expectCoreAvailable()
      expect(await isMemoryCoreAvailable()).toBe(true)
      const engine = new MemoryCoreEngine(agentDir)
      await rememberPatternNotes(engine, "atlas")
      process.env.OMO_PORT_DREAM_TARGET_TOKENS = "1"
      const capture: GenerateCapture = {}
      const adapter = new MemoryCoreDepthAdapter(agentDir, { generateText: fakeGenerate(capture) })
      // when
      const dream = await adapter.dream("atlas")
      const learned = await readParentLearned("atlas")
      // then
      expect(dream.status).toBe("budget_not_met")
      expect(dream.source).toBe("core")
      expect(dream.reason ?? "").toContain("budget=budget_not_met")
      expect(learned).toBeNull()
    }, 30_000)
  })
})
