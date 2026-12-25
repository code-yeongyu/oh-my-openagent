import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { createFeatureContext } from "../src/kernel/context.ts"
import type { HostClient, ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { Registration } from "../src/kernel/micro-feature.ts"
import {
  createMemoryFeature,
  JsonlMemoryEngine,
  type MemoryAgreementsResult,
  type MemoryFactsResult,
  type MemoryPeopleResult,
} from "../src/features/memory.ts"
import { isMemoryCoreAvailable } from "../src/features/memory-core-engine.ts"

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

const EXPECTED_COMMANDS = [
  "/memory",
  "/init",
  "/doctor",
  "/search",
  "/remember",
  "/reflect",
  "/dream",
  "/facts",
  "/memfs",
  "/memory-repository",
  "/people",
  "/agreements",
  "/palace",
]

describe("memory commands surface (P5 claims, facts/people/agreements lanes, synthetic guard)", () => {
  let agentDir = ""
  let projectDir = ""
  let savedAgentDir: string | undefined

  beforeEach(() => {
    savedAgentDir = process.env.OMO_CODING_AGENT_DIR
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-memory-commands-agent-"))
    projectDir = mkdtempSync(join(tmpdir(), "omo-port-memory-commands-project-"))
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

  describe("#given the feature claims", () => {
    it("#then commands are exactly the P5 list minus sleeptime/recompile (no mechanism), and tools include the new lanes", () => {
      // given
      const feature = createMemoryFeature(new JsonlMemoryEngine(agentDir))
      // when
      const commands = feature.claims?.commands ?? []
      const tools = feature.claims?.tools ?? []
      // then
      expect(commands).toEqual(EXPECTED_COMMANDS)
      expect(commands).not.toContain("/sleeptime")
      expect(commands).not.toContain("/recompile")
      expect(tools).toContain("memory_facts")
      expect(tools).toContain("memory_people")
      expect(tools).toContain("memory_agreements")
      expect(tools).toContain("memory_palace")
      expect(tools).toContain("memory_reflect")
      expect(tools).toContain("memory_dream")
    })
  })

  describe("#given an injected jsonl engine (local-fallback lanes)", () => {
    it("#when records are remembered with lane tags #then facts/people/agreements round-trip with source=local-fallback", async () => {
      // given
      const reg = await initFeature(new JsonlMemoryEngine(agentDir))
      const remember = toolOf(reg, "memory_remember")
      await remember.execute({ text: "Mina prefers green tea", tags: ["people:mina", "fact"] }, toolCtx("sisyphus"))
      await remember.execute({ text: "Deploy on Fridays only after the checklist", tags: ["agreement"] }, toolCtx("sisyphus"))
      await remember.execute({ text: "Harbour lights at dusk", tags: ["travel"] }, toolCtx("sisyphus"))
      await remember.execute({ text: "Untagged atlas note about tides" }, toolCtx("atlas"))
      // when
      const facts = (await toolOf(reg, "memory_facts").execute({}, toolCtx("sisyphus"))) as MemoryFactsResult
      const atlasFacts = (await toolOf(reg, "memory_facts").execute({}, toolCtx("atlas"))) as MemoryFactsResult
      const people = (await toolOf(reg, "memory_people").execute({}, toolCtx("sisyphus"))) as MemoryPeopleResult
      const agreements = (await toolOf(reg, "memory_agreements").execute({}, toolCtx("sisyphus"))) as MemoryAgreementsResult
      // then
      expect(facts.source).toBe("local-fallback")
      expect(facts.items.map((i) => i.text)).toContain("Mina prefers green tea")
      expect(atlasFacts.source).toBe("local-fallback")
      expect(atlasFacts.items.map((i) => i.text)).toContain("Untagged atlas note about tides")
      expect(people.source).toBe("local-fallback")
      expect(people.people.map((p) => p.slug)).toContain("mina")
      expect(JSON.stringify(people.people)).toContain("Mina prefers green tea")
      expect(agreements.source).toBe("local-fallback")
      expect(agreements.items.map((i) => i.text)).toContain("Deploy on Fridays only after the checklist")
      expect(agreements.items[0]?.by).toBe("agent")
    })

    it("#when write tools are called with __synthetic=true #then they refuse and nothing mutates", async () => {
      // given
      const reg = await initFeature(new JsonlMemoryEngine(agentDir))
      const remember = toolOf(reg, "memory_remember")
      await remember.execute({ text: "duplicate harbour note", tags: ["travel"] }, toolCtx("sisyphus"))
      await remember.execute({ text: "duplicate harbour note", tags: ["travel"] }, toolCtx("sisyphus"))
      const before = (await toolOf(reg, "memory_list").execute({}, toolCtx("sisyphus"))) as unknown[]
      expect(before.length).toBe(2)
      // when
      const syntheticRemember = await remember.execute(
        { text: "synthetic injected note", __synthetic: true },
        toolCtx("sisyphus"),
      )
      const syntheticReflect = await toolOf(reg, "memory_reflect").execute({ __synthetic: true }, toolCtx("sisyphus"))
      const syntheticDream = await toolOf(reg, "memory_dream").execute({ __synthetic: true }, toolCtx("sisyphus"))
      // then
      expect((syntheticRemember as { error?: string }).error ?? "").toContain("synthetic")
      expect((syntheticReflect as { error?: string }).error ?? "").toContain("synthetic")
      expect((syntheticDream as { error?: string }).error ?? "").toContain("synthetic")
      const after = (await toolOf(reg, "memory_list").execute({}, toolCtx("sisyphus"))) as Array<{ text: string }>
      expect(after.length).toBe(2)
      expect(after.map((r) => r.text)).not.toContain("synthetic injected note")
      // and a non-synthetic reflect still dedupes (guard is flag-specific)
      const reflected = (await toolOf(reg, "memory_reflect").execute({}, toolCtx("sisyphus"))) as { status?: string }
      expect(reflected.status).toBe("merged")
    })
  })

  describe("#given the default feature (real memory-core when available)", () => {
    it("#when core repo files exist at HEAD #then facts/people/agreements read the core lane (source=core)", async () => {
      // given
      const gitProbe = spawnSync("git", ["--version"], { encoding: "utf8" })
      expect(gitProbe.status, `git unavailable: ${gitProbe.stderr ?? gitProbe.error?.message ?? "spawn failed"}`).toBe(0)
      expect(await isMemoryCoreAvailable()).toBe(true)
      const reg = await initFeature()
      await toolOf(reg, "memory_remember").execute({ text: "seed note to init the repo", tags: ["ops"] }, toolCtx("sisyphus"))
      const core = (await import("@oh-my-opencode/memory-core")) as unknown as {
        buildIdentityPaths: (root: string, id: string) => { repo: string; locks: string }
        GitMemoryRepo: new (options: { dir: string; agentId: string }) => {
          dir: string
          commitWrite: (paths: string[], message: string, author: Record<string, unknown>) => Promise<unknown>
        }
        renderAgreementsFile: (existing: undefined, items: unknown[]) => string
        agreementId: (text: string) => string
      }
      const paths = core.buildIdentityPaths(join(agentDir, "memory"), "sisyphus")
      const repo = new core.GitMemoryRepo({ dir: paths.repo, agentId: "sisyphus" })
      const author = { agentId: "sisyphus", authorName: "omo-opencode-port", authorEmail: "port@omo.local" }
      const write = (rel: string, content: string): void => {
        mkdirSync(dirname(join(paths.repo, rel)), { recursive: true })
        writeFileSync(join(paths.repo, rel), content, "utf8")
      }
      write("notes/facts/2026-01.md", "---\ndescription: Explicit facts for 2026-01\n---\n\n- [2026-01-02] The build uses Bun.\n")
      write("people/mina/card.md", "---\ndescription: Person - Mina\n---\n\nIDENTITY: Mina, staff designer\nATTRIBUTE: prefers green tea\n")
      write(
        "system/agreements.md",
        core.renderAgreementsFile(undefined, [
          {
            id: core.agreementId("Call out risks early"),
            scope: "global",
            by: "human",
            text: "Call out risks early",
            n: 2,
            since: "2026-01-01",
            status: "active",
          },
        ]),
      )
      await repo.commitWrite(
        ["notes/facts/2026-01.md", "people/mina/card.md", "system/agreements.md"],
        "test: seed core lanes",
        author,
      )
      // when
      const facts = (await toolOf(reg, "memory_facts").execute({}, toolCtx("sisyphus"))) as MemoryFactsResult
      const people = (await toolOf(reg, "memory_people").execute({}, toolCtx("sisyphus"))) as MemoryPeopleResult
      const agreements = (await toolOf(reg, "memory_agreements").execute({}, toolCtx("sisyphus"))) as MemoryAgreementsResult
      // then
      expect(facts.source).toBe("core")
      expect(facts.items.map((i) => i.text)).toContain("The build uses Bun.")
      expect(people.source).toBe("core")
      expect(people.people.map((p) => p.slug)).toContain("mina")
      expect(people.people.find((p) => p.slug === "mina")?.entries).toContainEqual({
        prefix: "IDENTITY",
        content: "Mina, staff designer",
      })
      expect(agreements.source).toBe("core")
      expect(agreements.items.map((i) => i.text)).toContain("Call out risks early")
      expect(agreements.items[0]?.by).toBe("human")
    }, 30_000)

    it("#when nothing lane-specific is committed #then lanes stay labelled (fallback over core records) and never fake a source", async () => {
      // given
      const gitProbe = spawnSync("git", ["--version"], { encoding: "utf8" })
      expect(gitProbe.status, `git unavailable: ${gitProbe.stderr ?? gitProbe.error?.message ?? "spawn failed"}`).toBe(0)
      expect(await isMemoryCoreAvailable()).toBe(true)
      const reg = await initFeature()
      await toolOf(reg, "memory_remember").execute(
        { text: "Core-only plain note", tags: ["people:mina"] },
        toolCtx("atlas"),
      )
      // when
      const facts = (await toolOf(reg, "memory_facts").execute({}, toolCtx("atlas"))) as MemoryFactsResult
      const people = (await toolOf(reg, "memory_people").execute({}, toolCtx("atlas"))) as MemoryPeopleResult
      const agreements = (await toolOf(reg, "memory_agreements").execute({}, toolCtx("atlas"))) as MemoryAgreementsResult
      // then
      expect(["core", "local-fallback"]).toContain(facts.source)
      expect(["core", "local-fallback"]).toContain(people.source)
      expect(["core", "local-fallback"]).toContain(agreements.source)
      expect(Array.isArray(facts.items)).toBe(true)
      expect(Array.isArray(people.people)).toBe(true)
      expect(Array.isArray(agreements.items)).toBe(true)
      if (facts.source === "local-fallback") {
        expect(facts.items.map((i) => i.text)).toContain("Core-only plain note")
      }
      if (people.source === "local-fallback") {
        expect(people.people.map((p) => p.slug)).toContain("mina")
      }
    }, 30_000)
  })
})
