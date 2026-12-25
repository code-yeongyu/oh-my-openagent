import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createFeatureContext } from "../src/kernel/context.ts"
import type { HostClient, ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { Registration } from "../src/kernel/micro-feature.ts"
import {
  createKibitzerFeature,
  KIBITZER_NUDGE_TEXT_CAP_CHARS,
  KIBITZER_QUEUE_CAP_PER_SESSION,
  KibitzerQueue,
  type KibitzerFeatureDeps,
} from "../src/features/kibitzer.ts"
import type { MemoryEnginePort, MemorySearchHit } from "../src/features/memory.ts"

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

function baseCtx(): ToolContext {
  return { sessionID: "parent-1", agent: "sisyphus", ask: async () => undefined, abort: () => {} }
}

interface OutMessage {
  parts?: Array<{ type?: string; text?: string }>
}

function partTexts(output: { messages: OutMessage[] }): string[] {
  return output.messages.flatMap((m) => m.parts ?? []).map((p) => p.text ?? "")
}

describe("kibitzer microlith", () => {
  let projectDir = ""
  let agentDir = ""
  let savedEnv: string | undefined

  beforeEach(() => {
    savedEnv = process.env.OMO_PORT_KIBITZER
    delete process.env.OMO_PORT_KIBITZER
    projectDir = mkdtempSync(join(tmpdir(), "omo-port-kibitzer-"))
    agentDir = join(projectDir, "agent")
    mkdirSync(join(agentDir, "memory", "agents", "default", "notes"), { recursive: true })
  })

  afterEach(() => {
    if (savedEnv === undefined) delete process.env.OMO_PORT_KIBITZER
    else process.env.OMO_PORT_KIBITZER = savedEnv
    rmSync(projectDir, { recursive: true, force: true })
  })

  async function initKibitzer(
    input: {
      configEnabled?: boolean
      options?: Record<string, unknown>
      envOn?: boolean
      deps?: KibitzerFeatureDeps
      services?: Map<string, unknown>
    } = {},
  ): Promise<Registration> {
    if (input.envOn) process.env.OMO_PORT_KIBITZER = "1"
    const composed = createFeatureContext({
      client: mockClient,
      directory: projectDir,
      durableConfig: input.configEnabled ? { kibitzer: { enabled: true } } : {},
      options: input.options ?? {},
      ...(input.services ? { services: input.services } : {}),
    })
    const feature = createKibitzerFeature(input.deps)
    return feature.init(composed.forFeature(feature))
  }

  function fakeEngine(hits: MemorySearchHit[]): {
    engine: Pick<MemoryEnginePort, "search">
    calls: Array<{ agentID: string; query: string; limit: number | undefined }>
  } {
    const calls: Array<{ agentID: string; query: string; limit: number | undefined }> = []
    const engine: Pick<MemoryEnginePort, "search"> = {
      async search(agentID: string, query: string, limit?: number) {
        calls.push({ agentID, query, limit })
        return hits
      },
    }
    return { engine, calls }
  }

  function writeNote(rel: string, content: string): void {
    const file = join(agentDir, rel)
    mkdirSync(join(file, ".."), { recursive: true })
    writeFileSync(file, content, "utf8")
  }

  const enabledInput = { configEnabled: true, options: { kibitzer: true }, envOn: true }

  describe("#given no gates pass", () => {
    it("#then refuses every tool by default", async () => {
      // given
      const reg = await initKibitzer()
      // when
      const status = await toolOf(reg, "kibitzer_status").execute({}, baseCtx())
      const enqueued = await toolOf(reg, "kibitzer_enqueue").execute(
        { sessionID: "child-1", text: "check logs" },
        baseCtx(),
      )
      // then
      expect(status).toEqual({ error: "kibitzer disabled" })
      expect(enqueued).toEqual({ error: "kibitzer disabled" })
    })

    it("#then refuses every sidecar tool when gated off", async () => {
      // given
      const { engine } = fakeEngine([{ id: "n1", text: "deploy fridays", score: 1, tags: [] }])
      const reg = await initKibitzer({ deps: { agentDir, memoryEngine: engine } })
      // when
      const results = await Promise.all([
        toolOf(reg, "kibitzer_read").execute({ path: "memory/agents/default/notes/prefs.md" }, baseCtx()),
        toolOf(reg, "kibitzer_grep").execute({ pattern: "fridays" }, baseCtx()),
        toolOf(reg, "kibitzer_session_entries").execute({ sessionID: "child-1" }, baseCtx()),
        toolOf(reg, "kibitzer_memory_search").execute({ query: "fridays" }, baseCtx()),
        toolOf(reg, "kibitzer_nudge").execute({ sessionID: "child-1", text: "check logs" }, baseCtx()),
      ])
      // then
      for (const result of results) expect(result).toEqual({ error: "kibitzer disabled" })
    })

    it("#then stays disabled when only the env and options gates pass", async () => {
      // given
      const reg = await initKibitzer({ options: { kibitzer: true }, envOn: true })
      // when
      const result = await toolOf(reg, "kibitzer_status").execute({}, baseCtx())
      // then
      expect(result).toEqual({ error: "kibitzer disabled" })
    })
  })

  describe("#given all three gates pass", () => {
    it("#then drains enqueued nudges take-once", async () => {
      // given
      const reg = await initKibitzer(enabledInput)
      // when
      const enqueued = await toolOf(reg, "kibitzer_enqueue").execute(
        { sessionID: "child-1", text: "check the logs" },
        baseCtx(),
      )
      const status = await toolOf(reg, "kibitzer_status").execute({}, baseCtx())
      const drained = await toolOf(reg, "kibitzer_drain").execute({ sessionID: "child-1" }, baseCtx())
      const again = await toolOf(reg, "kibitzer_drain").execute({ sessionID: "child-1" }, baseCtx())
      // then
      expect(enqueued).toEqual({ enqueued: true, sessionID: "child-1", pending: 1 })
      // Additive feeder status field (kibitzer-feeder lane): no judge is
      // registered in this setup, so the feeder reports itself dormant.
      expect(status).toEqual({
        enabled: true,
        queued: 1,
        sessions: 1,
        feeder: { active: false, dormantReason: "generate-text-unavailable", wakesOffered: 0, wakesAccepted: 0 },
      })
      expect(drained).toEqual([{ sessionID: "child-1", text: "check the logs" }])
      expect(again).toEqual([])
    })

    it("#then accepts the nested features option flag", async () => {
      // given
      const reg = await initKibitzer({ configEnabled: true, options: { features: { kibitzer: true } }, envOn: true })
      // when
      const result = await toolOf(reg, "kibitzer_enqueue").execute(
        { sessionID: "child-1", text: "nested flag note" },
        baseCtx(),
      )
      // then
      expect(result).toEqual({ enqueued: true, sessionID: "child-1", pending: 1 })
    })

    it("#then delivers held nudges through the context transform once", async () => {
      // given
      const reg = await initKibitzer(enabledInput)
      await toolOf(reg, "kibitzer_enqueue").execute({ sessionID: "child-1", text: "check the logs" }, baseCtx())
      const hook = hookOf(reg, "request.context.messages")
      const first = { messages: [{ parts: [{ type: "text", text: "working" }] }] }
      const second = { messages: [{ parts: [{ type: "text", text: "working more" }] }] }
      // when
      await hook({ sessionID: "child-1" }, first)
      await hook({ sessionID: "child-1" }, second)
      // then
      expect(partTexts(first)).toContain("check the logs")
      expect(partTexts(second)).not.toContain("check the logs")
    })

    it("#then re-enqueues only the undelivered tail when appending fails partway", async () => {
      // given
      const reg = await initKibitzer(enabledInput)
      await toolOf(reg, "kibitzer_enqueue").execute({ sessionID: "child-1", text: "first hint" }, baseCtx())
      await toolOf(reg, "kibitzer_enqueue").execute({ sessionID: "child-1", text: "second hint" }, baseCtx())
      const hook = hookOf(reg, "request.context.messages")
      const parts: Array<{ type: string; text: string }> = [{ type: "text", text: "working" }]
      const realPush = parts.push.bind(parts)
      let pushes = 0
      const writableParts = parts as unknown as Record<string, unknown>
      writableParts["push"] = (...items: Array<{ type: string; text: string }>) => {
        pushes += 1
        if (pushes > 1) throw new Error("append boom")
        return realPush(...items)
      }
      const failing = { messages: [{ parts }] }
      // when
      await hook({ sessionID: "child-1" }, failing)
      const drained = await toolOf(reg, "kibitzer_drain").execute({ sessionID: "child-1" }, baseCtx())
      // then (first delivered to output, second re-enqueued undelivered)
      expect(partTexts(failing)).toContain("first hint")
      expect(drained).toEqual([{ sessionID: "child-1", text: "second hint" }])
    })

    it("#then drops held nudges on compaction", async () => {
      // given
      const reg = await initKibitzer(enabledInput)
      await toolOf(reg, "kibitzer_enqueue").execute({ sessionID: "child-1", text: "stale hint" }, baseCtx())
      const compact = hookOf(reg, "session.compacting")
      // when
      await compact({ sessionID: "child-1" }, { context: [] })
      const drained = await toolOf(reg, "kibitzer_drain").execute({ sessionID: "child-1" }, baseCtx())
      // then
      expect(drained).toEqual([])
    })
  })

  describe("#given all three gates pass (sidecar parity tools)", () => {
    it("#then claims exactly the admin plus five sidecar tools", async () => {
      // given
      const claims = createKibitzerFeature().claims?.tools
      // when / then
      expect(claims).toEqual([
        "kibitzer_status",
        "kibitzer_enqueue",
        "kibitzer_drain",
        "kibitzer_read",
        "kibitzer_grep",
        "kibitzer_session_entries",
        "kibitzer_memory_search",
        "kibitzer_nudge",
      ])
    })

    it("#then reads a note inside the memory agent directory", async () => {
      // given
      writeNote("memory/agents/default/notes/prefs.md", "deploys happen on fridays\n")
      const reg = await initKibitzer({ ...enabledInput, deps: { agentDir } })
      // when
      const result = (await toolOf(reg, "kibitzer_read").execute(
        { path: "memory/agents/default/notes/prefs.md" },
        baseCtx(),
      )) as { path?: string; text?: string; truncated?: boolean }
      // then
      expect(result.path).toBe("memory/agents/default/notes/prefs.md")
      expect(result.text).toContain("deploys happen on fridays")
      expect(result.truncated).toBe(false)
    })

    it("#then refuses read traversal, absolute paths, and symlink escapes", async () => {
      // given
      writeFileSync(join(projectDir, "outside.txt"), "secret outside", "utf8")
      symlinkSync(join(projectDir, "outside.txt"), join(agentDir, "memory", "agents", "default", "notes", "link.md"))
      const reg = await initKibitzer({ ...enabledInput, deps: { agentDir } })
      // when
      const traversal = await toolOf(reg, "kibitzer_read").execute({ path: "../../outside.txt" }, baseCtx())
      const absolute = await toolOf(reg, "kibitzer_read").execute({ path: join(projectDir, "outside.txt") }, baseCtx())
      const symlink = await toolOf(reg, "kibitzer_read").execute(
        { path: "memory/agents/default/notes/link.md" },
        baseCtx(),
      )
      // then
      expect(traversal).toEqual({ error: "path escapes the memory agent directory" })
      expect(absolute).toEqual({ error: "path escapes the memory agent directory" })
      expect(symlink).toEqual({ error: "path escapes the memory agent directory" })
    })

    it("#then reports a missing note honestly", async () => {
      // given
      const reg = await initKibitzer({ ...enabledInput, deps: { agentDir } })
      // when
      const result = await toolOf(reg, "kibitzer_read").execute({ path: "memory/nope.md" }, baseCtx())
      // then
      expect(result).toEqual({ error: "file not found: memory/nope.md" })
    })

    it("#then grep finds a note on disk when no engine resolves", async () => {
      // given
      writeNote("memory/agents/default/notes/prefs.md", "deploys happen on fridays\nkeep changelogs short\n")
      const reg = await initKibitzer({ ...enabledInput, deps: { agentDir } })
      // when
      const result = (await toolOf(reg, "kibitzer_grep").execute({ pattern: "fridays" }, baseCtx())) as {
        matches?: Array<{ path?: string; line?: number; text?: string }>
        source?: string
      }
      // then
      expect(result.source).toBe("filesystem")
      expect(result.matches).toHaveLength(1)
      expect(result.matches?.[0]?.path).toBe("memory/agents/default/notes/prefs.md")
      expect(result.matches?.[0]?.line).toBe(1)
      expect(result.matches?.[0]?.text).toContain("fridays")
    })

    it("#then grep delegates to the memory engine when one resolves", async () => {
      // given
      const { engine, calls } = fakeEngine([{ id: "note-1", text: "deploy fridays", score: 0.5, tags: ["ops"] }])
      const reg = await initKibitzer({ ...enabledInput, deps: { agentDir, memoryEngine: engine } })
      // when
      const result = (await toolOf(reg, "kibitzer_grep").execute({ pattern: "fridays" }, baseCtx())) as {
        matches?: Array<{ path?: string; text?: string; score?: number }>
        source?: string
      }
      // then
      expect(result.source).toBe("memory-engine")
      expect(result.matches).toEqual([{ path: "note-1", text: "deploy fridays", score: 0.5 }])
      expect(calls).toEqual([{ agentID: "sisyphus", query: "fridays", limit: 40 }])
    })

    it("#then grep refuses a traversal path", async () => {
      // given
      const reg = await initKibitzer({ ...enabledInput, deps: { agentDir } })
      // when
      const result = await toolOf(reg, "kibitzer_grep").execute({ pattern: "x", path: "../outside" }, baseCtx())
      // then
      expect(result).toEqual({ error: "path escapes the memory agent directory" })
    })

    it("#then memory_search delegates to the injected engine", async () => {
      // given
      const hits: MemorySearchHit[] = [{ id: "n1", text: "deploy fridays", score: 1, tags: [] }]
      const { engine, calls } = fakeEngine(hits)
      const reg = await initKibitzer({ ...enabledInput, deps: { agentDir, memoryEngine: engine } })
      // when
      const result = await toolOf(reg, "kibitzer_memory_search").execute({ query: "deploy", limit: 5 }, baseCtx())
      // then
      expect(result).toEqual(hits)
      expect(calls).toEqual([{ agentID: "sisyphus", query: "deploy", limit: 5 }])
    })

    it("#then memory_search delegates to the services memory engine", async () => {
      // given
      const hits: MemorySearchHit[] = [{ id: "n2", text: "short changelogs", score: 1, tags: [] }]
      const { engine, calls } = fakeEngine(hits)
      const services = new Map<string, unknown>([["memory", engine]])
      const reg = await initKibitzer({ ...enabledInput, deps: { agentDir }, services })
      // when
      const result = await toolOf(reg, "kibitzer_memory_search").execute({ query: "changelogs" }, baseCtx())
      // then
      expect(result).toEqual(hits)
      expect(calls).toEqual([{ agentID: "sisyphus", query: "changelogs", limit: undefined }])
    })

    it("#then memory_search answers honestly when no engine resolves", async () => {
      // given
      const reg = await initKibitzer({ ...enabledInput, deps: { agentDir } })
      // when
      const result = await toolOf(reg, "kibitzer_memory_search").execute({ query: "anything" }, baseCtx())
      // then
      expect(result).toEqual({ error: "memory engine unavailable" })
    })

    it("#then session_entries returns queued entries without draining, and empty+reason for unknown sessions", async () => {
      // given
      const reg = await initKibitzer({ ...enabledInput, deps: { agentDir } })
      await toolOf(reg, "kibitzer_nudge").execute({ sessionID: "child-1", text: "check the logs" }, baseCtx())
      // when
      const known = (await toolOf(reg, "kibitzer_session_entries").execute({ sessionID: "child-1" }, baseCtx())) as {
        entries?: Array<{ sessionID?: string; text?: string; kind?: string }>
        queued?: number
      }
      const unknown = await toolOf(reg, "kibitzer_session_entries").execute({ sessionID: "ghost" }, baseCtx())
      const drained = await toolOf(reg, "kibitzer_drain").execute({ sessionID: "child-1" }, baseCtx())
      // then
      expect(known.queued).toBe(1)
      expect(known.entries).toHaveLength(1)
      expect(known.entries?.[0]).toMatchObject({ sessionID: "child-1", text: "check the logs", kind: "queued" })
      expect(unknown).toEqual({ entries: [], queued: 0, reason: "no queued or observed entries for session" })
      expect(drained).toEqual([{ sessionID: "child-1", text: "check the logs" }])
    })

    it("#then session_entries merges a services observation log", async () => {
      // given
      const services = new Map<string, unknown>([
        ["kibitzer:observations", [{ sessionID: "child-9", text: "earlier hint", kind: "drained", at: "2026-01-01T00:00:00.000Z" }]],
      ])
      const reg = await initKibitzer({ ...enabledInput, deps: { agentDir }, services })
      // when
      const result = (await toolOf(reg, "kibitzer_session_entries").execute({ sessionID: "child-9" }, baseCtx())) as {
        entries?: Array<{ sessionID?: string; text?: string; kind?: string; source?: string }>
        source?: string
      }
      // then
      expect(result.source).toBe("queue+observation-log")
      expect(result.entries).toHaveLength(1)
      expect(result.entries?.[0]).toMatchObject({ sessionID: "child-9", text: "earlier hint", kind: "drained", source: "observation-log" })
    })

    it("#then nudge still reaches the session through the context transform", async () => {
      // given
      const reg = await initKibitzer({ ...enabledInput, deps: { agentDir } })
      await toolOf(reg, "kibitzer_nudge").execute({ sessionID: "child-1", text: "check the logs" }, baseCtx())
      const hook = hookOf(reg, "request.context.messages")
      const output = { messages: [{ parts: [{ type: "text", text: "working" }] }] }
      // when
      await hook({ sessionID: "child-1" }, output)
      // then
      expect(partTexts(output)).toContain("check the logs")
    })

    it("#then nudge enforces the text cap, queue cap, and path-safe sessionID", async () => {
      // given
      const reg = await initKibitzer({ ...enabledInput, deps: { agentDir } })
      const nudge = toolOf(reg, "kibitzer_nudge")
      // when
      const tooLong = await nudge.execute(
        { sessionID: "child-1", text: "x".repeat(KIBITZER_NUDGE_TEXT_CAP_CHARS + 1) },
        baseCtx(),
      )
      const atCap = await nudge.execute(
        { sessionID: "child-1", text: "x".repeat(KIBITZER_NUDGE_TEXT_CAP_CHARS) },
        baseCtx(),
      )
      const traversalID = await nudge.execute({ sessionID: "../evil", text: "hi" }, baseCtx())
      const slashID = await nudge.execute({ sessionID: "a/b", text: "hi" }, baseCtx())
      // then
      expect(tooLong).toEqual({ error: `text exceeds ${KIBITZER_NUDGE_TEXT_CAP_CHARS} character cap` })
      expect(atCap).toEqual({ enqueued: true, sessionID: "child-1", pending: 1 })
      expect(traversalID).toEqual({ error: "sessionID must be a path-safe identifier" })
      expect(slashID).toEqual({ error: "sessionID must be a path-safe identifier" })

      // given a session at the queue cap
      const capReg = await initKibitzer({ ...enabledInput, deps: { agentDir } })
      const capNudge = toolOf(capReg, "kibitzer_nudge")
      for (let i = 0; i < KIBITZER_QUEUE_CAP_PER_SESSION; i++) {
        await capNudge.execute({ sessionID: "child-2", text: `hint ${i}` }, baseCtx())
      }
      // when
      const overflow = await capNudge.execute({ sessionID: "child-2", text: "one too many" }, baseCtx())
      // then
      expect(overflow).toEqual({ error: `kibitzer queue full for session (cap ${KIBITZER_QUEUE_CAP_PER_SESSION})` })
    })
  })

  describe("KibitzerQueue", () => {
    it("#then drains take-once per session and drops held nudges", () => {
      // given
      const queue = new KibitzerQueue()
      queue.enqueue({ sessionID: "a", text: "one" })
      queue.enqueue({ sessionID: "a", text: "two" })
      queue.enqueue({ sessionID: "b", text: "three" })
      // when
      const drainedA = queue.drainTakeOnce("a")
      // then
      expect(drainedA).toEqual([
        { sessionID: "a", text: "one" },
        { sessionID: "a", text: "two" },
      ])
      expect(queue.drainTakeOnce("a")).toEqual([])
      queue.dropHeld()
      expect(queue.drainTakeOnce()).toEqual([])
    })

    it("#then peeks without draining and records observations", () => {
      // given
      const queue = new KibitzerQueue()
      queue.enqueue({ sessionID: "a", text: "one" })
      // when
      const peeked = queue.peek("a")
      const drained = queue.drainTakeOnce("a")
      // then
      expect(peeked).toEqual([{ sessionID: "a", text: "one" }])
      expect(drained).toEqual([{ sessionID: "a", text: "one" }])
      expect(queue.observed("a").map((o) => o.kind)).toEqual(["queued", "drained"])
      expect(queue.observed("ghost")).toEqual([])
    })
  })
})
