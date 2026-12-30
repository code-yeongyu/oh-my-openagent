import { expect, test } from "bun:test"
import { SessionManager } from "@code-yeongyu/senpi"

import { createMemoryBinding, MEMORY_BINDING_CUSTOM_TYPE } from "../components/memory/binding"
import { ACCEPTED_TURNS_ENTRY_TYPE, createMemoryNudgeWiring } from "../components/memory/nudge-wiring"
import { readSessionSurface } from "../components/memory/session-binding"
import { INITIAL_SKILLS_ENTRY, registerInitialSkills } from "../components/thread/initial-skills"
import { OPENED_BY_ENTRY, registerOpenedBy } from "../components/thread/opened-by"
import { createPrewarmDiagnostics } from "./prewarm-diagnostics"

/** The engine memoizes a fold per reducer, so a whole read is a new reducer or a getEntries() call. */
function countWholeReads(manager: SessionManager) {
  const reducers = new Set<unknown>()
  let entryReads = 0
  const counted = new Proxy(manager, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property)
      if (typeof value !== "function") return value
      return (...args: unknown[]) => {
        if (property === "reduceHistory") reducers.add(args[0])
        if (property === "getEntries") entryReads += 1
        return Reflect.apply(value, target, args)
      }
    },
  })
  return { counted, wholeReads: () => reducers.size + entryReads }
}

test("#given a session that holds every start-up record #when it opens #then the components find their records in one read of the history", async () => {
  const manager = SessionManager.inMemory()
  const sessionId = manager.getSessionId()
  const binding = createMemoryBinding({ identity: "named-agent", repoPath: "/memory", boundAt: 1 })
  manager.appendCustomEntry(INITIAL_SKILLS_ENTRY, { names: ["gateway-lead"] })
  manager.appendCustomEntry(OPENED_BY_ENTRY, { thread: "dur-lead", device: "dev-a" })
  manager.appendCustomEntry(MEMORY_BINDING_CUSTOM_TYPE, binding)
  manager.appendCustomEntry("prompt-cache-prewarm", { phase: "skipped", reason: "blocked" })
  manager.appendCustomEntry(ACCEPTED_TURNS_ENTRY_TYPE, {
    version: 1,
    sessionId,
    priorUserTurns: 8,
    sessionBaselineTurns: 6,
  })
  const { counted, wholeReads } = countWholeReads(manager)
  const handlers: { event: string; handler: (payload: unknown, ctx?: unknown) => unknown }[] = []
  const appended: string[] = []
  const warnings: string[] = []
  const creations: unknown[] = []
  const pi = {
    sessionContext: {},
    on: (event: string, handler: (payload: unknown, ctx?: unknown) => unknown) => handlers.push({ event, handler }),
    appendEntry: (customType: string) => appended.push(customType),
  }
  const logger = { warn: (line: string) => warnings.push(line), info() {}, error() {}, debug() {} }
  createPrewarmDiagnostics(pi as never, logger as never)
  registerOpenedBy(pi as never, {
    store: () => ({ recordThreadCreation: async (row: unknown) => creations.push(row) }) as never,
    thisDevice: async () => "dev-b",
  })
  registerInitialSkills(pi as never, { logger } as never)
  const nudge = createMemoryNudgeWiring({
    resolveContext: () => undefined,
    resolveSettings: () => ({ enabled: true, everyUserTurns: 2 }),
  })
  nudge.register(pi as never)

  const ctx = { sessionManager: counted }
  for (const event of ["session_start", "resources_discover"])
    for (const entry of handlers.filter((candidate) => candidate.event === event))
      await entry.handler({ type: event }, ctx)

  expect(await readSessionSurface(ctx).readLatestBinding()).toEqual(binding)
  expect(nudge.provenance(sessionId)).toEqual({ sessionId, userTurns: 8 })
  expect(creations).toEqual([expect.objectContaining({ creator_durable_id: "dur-lead", creator_device: "dev-a" })])
  expect(warnings).toHaveLength(1)
  expect(appended).toEqual([])
  expect(wholeReads()).toBe(1)
})
