import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isMemoryCoreAvailable, MemoryCoreEngine } from "../src/features/memory-core-engine.ts"
import { MemoryCoreDepthAdapter, type MemoryGenerateTextFn } from "../src/features/memory-depth.ts"

const MERGED = "deploy Friday evening: ship the release checklist and run the final verification pass."

interface GenerateCapture {
  prompt?: string
}

/** Fake generate-text: reads the note sections out of the prompt and merges the two deploy notes. */
function fakeMergeGenerate(capture: GenerateCapture): MemoryGenerateTextFn {
  return async (input: string | { prompt: string; system?: string }) => {
    const prompt = typeof input === "string" ? input : input.prompt
    capture.prompt = prompt
    const sections = new Map<string, string>()
    for (const match of prompt.matchAll(/### (notes\/[^\n]+)\n([^\n]*)/g)) {
      if (match[1] && match[2] !== undefined) sections.set(match[1], match[2])
    }
    let into = ""
    let evening = ""
    for (const [path, body] of sections) {
      if (body.includes("deploy on Friday evening")) evening = path
      else if (body.includes("deploy Friday")) into = path
    }
    if (!into || !evening) throw new Error(`fake generate could not find deploy notes in prompt: ${[...sections.keys()].join(",")}`)
    const operations = [{ op: "merge_into", from: [into, evening], into, content: MERGED }]
    // Fenced on purpose: the adapter must extract the JSON object substring defensively.
    return "```json\n" + JSON.stringify({ operations }) + "\n```"
  }
}

describe("memory semantic reflect (generate-text producer)", () => {
  let agentDir = ""
  let savedAgentDir: string | undefined

  beforeEach(() => {
    savedAgentDir = process.env.OMO_CODING_AGENT_DIR
    agentDir = mkdtempSync(join(tmpdir(), "omo-port-semantic-reflect-agent-"))
    process.env.OMO_CODING_AGENT_DIR = agentDir
  })

  afterEach(() => {
    if (savedAgentDir === undefined) delete process.env.OMO_CODING_AGENT_DIR
    else process.env.OMO_CODING_AGENT_DIR = savedAgentDir
    rmSync(agentDir, { recursive: true, force: true })
  })

  function expectCoreAvailable(): void {
    const gitProbe = spawnSync("git", ["--version"], { encoding: "utf8" })
    expect(gitProbe.status, `git unavailable: ${gitProbe.stderr ?? gitProbe.error?.message ?? "spawn failed"}`).toBe(0)
  }

  async function parentRepoDir(agent: string): Promise<string> {
    const mod = (await import("@oh-my-opencode/memory-core")) as unknown as {
      buildIdentityPaths?: (memoryRoot: string, id: string) => { repo: string }
    }
    if (typeof mod.buildIdentityPaths !== "function") throw new Error("buildIdentityPaths not exported by memory-core")
    return mod.buildIdentityPaths(join(agentDir, "memory"), agent).repo
  }

  async function rememberDeployPair(engine: MemoryCoreEngine, agent: string): Promise<{ intoPath: string; eveningPath: string }> {
    const first = await engine.remember(agent, "deploy Friday: ship the release checklist", ["ops"])
    const second = await engine.remember(agent, "deploy on Friday evening: final verification pass", ["ops"])
    return { intoPath: `notes/${first.id}.md`, eveningPath: `notes/${second.id}.md` }
  }

  describe("#given a committed core repo with two related deploy notes", () => {
    it("#when reflect runs with a fake generateText #then the merged note lands in the parent repo and the merged-away note is gone", async () => {
      // given
      expectCoreAvailable()
      expect(await isMemoryCoreAvailable()).toBe(true)
      const engine = new MemoryCoreEngine(agentDir)
      const { intoPath, eveningPath } = await rememberDeployPair(engine, "sisyphus")
      const capture: GenerateCapture = {}
      const adapter = new MemoryCoreDepthAdapter(agentDir, { generateText: fakeMergeGenerate(capture) })
      // when
      const result = await adapter.reflect("sisyphus")
      const listed = await engine.list("sisyphus")
      const repoDir = await parentRepoDir("sisyphus")
      // then
      expect(result.source).toBe("core")
      expect(result.status).toBe("merged")
      expect(result.merged).toBeGreaterThanOrEqual(1)
      expect(result.reason ?? "").toContain("semantic reflect via generate")
      expect(capture.prompt ?? "").toContain("STRICT JSON")
      expect(capture.prompt ?? "").toContain("deploy Friday: ship the release checklist")
      expect(capture.prompt ?? "").toContain("deploy on Friday evening: final verification pass")
      expect(listed.length).toBe(1)
      expect(listed[0]?.text).toContain("final verification pass")
      expect(listed[0]?.text).toContain("release checklist")
      expect(existsSync(join(repoDir, eveningPath))).toBe(false)
      const target = readFileSync(join(repoDir, intoPath), "utf8")
      expect(target).toContain("description:")
      expect(target).toContain(MERGED)
    }, 30_000)

    it("#when reflect runs with generate-text resolved from a services map #then the semantic merge still lands", async () => {
      // given
      expectCoreAvailable()
      expect(await isMemoryCoreAvailable()).toBe(true)
      const engine = new MemoryCoreEngine(agentDir)
      const { intoPath, eveningPath } = await rememberDeployPair(engine, "atlas")
      const capture: GenerateCapture = {}
      const services = new Map<string, unknown>([["generate-text", fakeMergeGenerate(capture)]])
      const adapter = new MemoryCoreDepthAdapter(agentDir, services)
      // when
      const result = await adapter.reflect("atlas")
      const listed = await engine.list("atlas")
      const repoDir = await parentRepoDir("atlas")
      // then
      expect(result.source).toBe("core")
      expect(result.status).toBe("merged")
      expect(result.reason ?? "").toContain("semantic reflect via generate")
      expect(listed.length).toBe(1)
      expect(existsSync(join(repoDir, eveningPath))).toBe(false)
      expect(readFileSync(join(repoDir, intoPath), "utf8")).toContain(MERGED)
    }, 30_000)
  })

  describe("#given duplicate identical notes and a throwing generate", () => {
    it("#when reflect runs #then deterministic dedupe still merges and the reason mentions fallback", async () => {
      // given
      expectCoreAvailable()
      expect(await isMemoryCoreAvailable()).toBe(true)
      const engine = new MemoryCoreEngine(agentDir)
      await engine.remember("sisyphus", "deploy Friday: ship the release checklist", ["ops"])
      await engine.remember("sisyphus", "deploy Friday: ship the release checklist", ["ops"])
      const throwing: MemoryGenerateTextFn = async () => {
        throw new Error("model down")
      }
      const adapter = new MemoryCoreDepthAdapter(agentDir, { generateText: throwing })
      // when
      const result = await adapter.reflect("sisyphus")
      const listed = await engine.list("sisyphus")
      // then
      expect(result.source).toBe("core")
      expect(result.status).toBe("merged")
      expect(result.merged).toBe(1)
      expect(result.reason ?? "").toContain("fallback")
      expect(listed.length).toBe(1)
      expect(listed[0]?.text).toBe("deploy Friday: ship the release checklist")
    }, 30_000)
  })
})
