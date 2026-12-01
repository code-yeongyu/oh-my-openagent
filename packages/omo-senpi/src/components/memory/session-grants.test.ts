// The engine's session grants (senpi#7944, omo#16050) at the memory component's real boundary: the
// component, a real seeded memory repository and the host events a session goes through. Only the
// reflection runtime is replaced so a settle never spawns a worker.
import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, readdirSync, realpathSync } from "node:fs"
import { mkdtemp } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { GitMemoryRepo, PendingNudges, resolveMemoryIdentity, type MemoryIdentity } from "@oh-my-opencode/memory-core"

import { ensureIdentityRuntimeDirs } from "./context"
import type { MemoryIdentityRuntime } from "./identity-runtime"
import { MEMORY_BINDING_CUSTOM_TYPE, createMemoryComponent } from "./index"
import { MemoryFakeExtensionAPI, componentContext, loadedMemoryConfig, memorySettings } from "./memory.test-support"
import { PROJECTION_PIN_ENTRY_TYPE } from "./projection-pin"
import { RECALL_CUSTOM_TYPE } from "./recall-session-read"
import { rmEfaultTolerant } from "./teardown.test-support"

const PERSONA_BODY = "Aria charts the tidal archives by lantern light."
const NO_SESSION_FIELD = Symbol("no session field")
const BRANCH = [
  { type: "message", id: "u-1", message: { role: "user", content: [{ type: "text", text: "Map the tide tables." }] } },
  { type: "message", id: "a-1", message: { role: "assistant", content: [{ type: "text", text: "Mapped." }] } },
]

const roots: string[] = []
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  await Promise.all(
    roots.splice(0).map((root) => rmEfaultTolerant(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })),
  )
})

type Grants = unknown

async function host(): Promise<{ readonly pi: MemoryFakeExtensionAPI; readonly identity: MemoryIdentity }> {
  const root = realpathSync.native(await mkdtemp(join(tmpdir(), "omo-memory-grants-")))
  roots.push(root)
  const cwd = join(root, "project")
  const env = { OMO_MEMORY_HOME: join(root, "memory") }
  const defaults = memorySettings()
  // A high debounce keeps the facts child from launching: the queue entry itself is the capture under test.
  const settings = memorySettings({ facts: { ...defaults.facts, debounce_settles: 1000 } })
  const identity = resolveMemoryIdentity(settings.agent, cwd, env)
  const repo = new GitMemoryRepo({ dir: identity.paths.repo, agentId: identity.id })
  await repo.init({
    seedFiles: [{ relativePath: "system/persona.md", content: `---\ndescription: Persona\n---\n${PERSONA_BODY}\n` }],
  })
  await ensureIdentityRuntimeDirs(identity.paths)
  const pi = new MemoryFakeExtensionAPI()
  const runtime = { store: { evaluate: async () => null }, launch: () => {}, reconcile: async () => {}, settled: async () => {} }
  createMemoryComponent({
    env,
    loadConfig: () => loadedMemoryConfig(settings),
    resolveCwd: () => cwd,
    createRuntime: () => runtime as unknown as MemoryIdentityRuntime,
  }).register(pi, componentContext())
  return { pi, identity }
}

function eventContext(sessionId: string, grants: Grants, statuses: Array<string | undefined>): Record<string, unknown> {
  return {
    sessionManager: {
      getEntryCount: () => BRANCH.length,
      getEntries: async () => [],
      getSessionId: () => sessionId,
      getBranch: async () => [...BRANCH],
    },
    ui: { notify: () => {}, setStatus: (_key: string, text?: string) => statuses.push(text) },
    ...(grants === NO_SESSION_FIELD ? {} : { session: { grants } }),
  }
}

async function runSession(
  h: { readonly pi: MemoryFakeExtensionAPI; readonly identity: MemoryIdentity },
  sessionId: string,
  grants: Grants,
) {
  const statuses: Array<string | undefined> = []
  const ctx = eventContext(sessionId, grants, statuses)
  const firstEntry = h.pi.entries.length
  const queuedBefore = queued(h.identity)
  await h.pi.dispatch("session_start", { type: "session_start" }, ctx)
  await h.pi.dispatch("input", { source: "interactive", inputId: `${sessionId}-in`, text: "Map the tide tables." }, ctx)
  await h.pi.dispatch("input_disposition", { inputId: `${sessionId}-in`, disposition: "started" }, ctx)
  await new PendingNudges(h.identity.paths.recallPending).write(sessionId, [{ path: "system/persona.md", hint: "persona" }])
  const results = await h.pi.dispatch(
    "before_agent_start",
    { type: "before_agent_start", prompt: "Map the tide tables.", systemPrompt: "You are senpi." },
    ctx,
  )
  await h.pi.dispatch("agent_end", { type: "agent_end", messages: [] }, ctx)
  await h.pi.dispatch("agent_settled", { type: "agent_settled" }, ctx)
  const tool = h.pi.tools.find((candidate) => candidate.name === "memory")
  const execute = tool?.execute as (...args: unknown[]) => Promise<{ readonly isError?: boolean }>
  const write = await execute(
    `${sessionId}-call`,
    { command: "create", reason: "note", file_path: `notes/${sessionId}.md`, description: "Note", file_text: "tide" },
    undefined,
    undefined,
    ctx,
  )
  cleanups.push(async () => {
    await h.pi.dispatch("session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx)
  })
  const entryTypes = h.pi.entries.slice(firstEntry).map((entry) => entry.customType)
  return {
    bound: entryTypes.includes(MEMORY_BINDING_CUSTOM_TYPE),
    pinned: entryTypes.includes(PROJECTION_PIN_ENTRY_TYPE),
    projected: results.some((result) => JSON.stringify(result ?? null).includes(PERSONA_BODY)),
    recalled: results.some((result) => JSON.stringify(result ?? null).includes(RECALL_CUSTOM_TYPE)),
    memoryStatus: statuses.some((text) => text !== undefined),
    transcript: existsSync(join(h.identity.paths.transcripts, sessionId)),
    factsQueued: queued(h.identity) > queuedBefore,
    toolWrote: write.isError !== true,
  }
}

function queued(identity: MemoryIdentity): number {
  if (!existsSync(identity.paths.factsQueue)) return 0
  return readdirSync(identity.paths.factsQueue).length
}

const EVERYTHING = {
  bound: true,
  pinned: true,
  projected: true,
  recalled: true,
  memoryStatus: true,
  transcript: true,
  factsQueued: true,
  toolWrote: true,
}
const NOTHING = {
  bound: false,
  pinned: false,
  projected: false,
  recalled: false,
  memoryStatus: false,
  transcript: false,
  factsQueued: false,
  toolWrote: false,
}

describe("memory honours the engine's session grants", () => {
  test("#given a session granted nothing beside an unrestricted one on the same host #when both run a turn #then the restricted one leaves no trace and the other is unchanged", async () => {
    // given
    const h = await host()

    // when
    const restricted = await runSession(h, "session-restricted", new Set<string>())
    const unrestricted = await runSession(h, "session-open", NO_SESSION_FIELD)

    // then
    expect(restricted).toEqual(NOTHING)
    expect(unrestricted).toEqual(EVERYTHING)
  }, 60_000)

  test("#given only memory.read #when the session runs a turn #then memory is projected and recalled but nothing is captured or written", async () => {
    // given
    const h = await host()

    // when
    const observed = await runSession(h, "session-reader", new Set(["memory.read"]))

    // then
    expect(observed).toEqual({ ...NOTHING, pinned: true, projected: true, recalled: true, memoryStatus: true })
  }, 60_000)

  test("#given only memory.write #when the session runs a turn #then it is captured and may write but sees no projection, recall or status", async () => {
    // given
    const h = await host()

    // when
    const observed = await runSession(h, "session-writer", ["memory.write"])

    // then
    expect(observed).toEqual({ ...NOTHING, bound: true, transcript: true, factsQueued: true, toolWrote: true })
  }, 60_000)

  test.each([
    ["a string", "memory.read"],
    ["an array holding a non-string", ["memory.read", "memory.write", 7]],
    ["an object", { read: true }],
  ])("#given malformed grants (%s) #when the session runs a turn #then nothing is granted", async (_label, grants) => {
    // given
    const h = await host()

    // when
    const observed = await runSession(h, "session-malformed", grants)

    // then
    expect(observed).toEqual(NOTHING)
  }, 60_000)

  test("#given a session whose grants are undefined #when it runs a turn #then memory behaves exactly as for an unrestricted session", async () => {
    // given
    const h = await host()

    // when
    const observed = await runSession(h, "session-undefined", undefined)

    // then
    expect(observed).toEqual(EVERYTHING)
  }, 60_000)
})
