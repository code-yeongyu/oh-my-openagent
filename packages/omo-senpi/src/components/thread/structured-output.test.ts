import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import type { ThreadToolResult } from "./contracts"
import { createGatewayStore, type GatewayStore } from "./gateway/store"
import {
  JSON_SCHEMA_CONTEXT_KEY,
  JSON_SCHEMA_ENTRY,
  STRUCTURED_OUTPUT_ASK,
  registerStructuredOutput,
} from "./structured-output"
import { createRemoteThreadFixture } from "./thread-remote-fixture"
import { createThreadTools, type ThreadHost } from "./tools"

/**
 * FAP `json_schema`, prompted (protocol contract): the schema reaches the new session, every turn asks for one JSON value,
 * each ended turn's answer is parsed and validated, and thread_read reports the newest turn's `structured_output` or
 * `structured_error`. A thread created without `json_schema` reads exactly as before.
 */

const fixture = createRemoteThreadFixture()
const directories: string[] = []
const stores: GatewayStore[] = []
afterEach(async () => {
  await fixture.cleanup()
  await Promise.all(stores.splice(0).map((store) => store.dispose()))
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const SCHEMA = {
  type: "object",
  properties: { count: { type: "integer", minimum: 1 } },
  required: ["count"],
  additionalProperties: false,
}

function creator() {
  const opened: Parameters<ThreadHost["openSession"]>[0][] = []
  const host = {
    socket: "/tmp/structured-output.sock",
    listSessions: async () => [],
    openSession: async (params: Parameters<ThreadHost["openSession"]>[0]) => {
      opened.push(params)
      return { sessionId: "rpc-new", durableSessionId: "dur-new", cwd: process.cwd(), name: "json", status: "open" }
    },
  } as unknown as ThreadHost
  const agentDir = mkdtempSync(join(tmpdir(), "structured-output-"))
  directories.push(agentDir)
  const store = createGatewayStore({ agentDir })
  stores.push(store)
  const tools = createThreadTools({
    host,
    store,
    stateDirectory: agentDir,
    callerSessionId: () => "caller",
    callerWorkspaceRoot: () => process.cwd(),
  })
  const tool = tools.find((candidate) => candidate.name === "thread_create")
  if (tool === undefined) throw new Error("thread_create must be registered")
  let call = 0
  const create = async (args: Record<string, unknown>): Promise<ThreadToolResult> => {
    call += 1
    const result = await tool.execute(`call-${call}`, args, undefined, undefined, undefined as never)
    return result.details.result as ThreadToolResult
  }
  return { opened, create }
}

function sessionSide(context: Record<string, string>, entries: unknown[] = []) {
  const handlers = new Map<string, ((payload: unknown, ctx?: unknown) => unknown)[]>()
  const pi = {
    sessionContext: context,
    on(event: string, handler: (payload: unknown, ctx?: unknown) => unknown) {
      handlers.set(event, [...(handlers.get(event) ?? []), handler])
    },
    appendEntry(customType: string, data?: unknown) {
      entries.push({ type: "custom", customType, data })
    },
  }
  registerStructuredOutput(pi as never, { logger: { warn() {}, info() {}, error() {}, debug() {} } } as never)
  const fire = async (event: string, payload: unknown) => {
    let last: unknown
    for (const handler of handlers.get(event) ?? [])
      last = await handler(payload, { sessionManager: { getEntries: async () => entries } })
    return last
  }
  return {
    entries,
    start: () => fire("session_start", { type: "session_start" }),
    instructions: async () =>
      (
        (await fire("before_agent_start", { type: "before_agent_start", systemPrompt: "BASE" })) as
          { systemPrompt?: string } | undefined
      )?.systemPrompt ?? "BASE",
    answer: async (text: string, stopReason = "stop") => {
      const assistant = { role: "assistant", content: [{ type: "text", text }], stopReason }
      entries.push({ type: "message", message: assistant })
      await fire("agent_end", { type: "agent_end", messages: [assistant] })
    },
  }
}

function readThroughTool(entries: readonly unknown[]) {
  const thread = "structured-peer"
  const surface = fixture.surface(undefined, { diskSessions: [thread], sessions: [] })
  writeFileSync(join(surface.agentDir, `${thread}.jsonl`), entries.map((entry) => JSON.stringify(entry)).join("\n"))
  return surface.run("thread_read", { thread })
}

test("#given a new thread with json_schema #when it is created #then the schema rides on the open; with thread it is refused and nothing opens", async () => {
  const c = creator()
  expect(await c.create({ name: "json", json_schema: SCHEMA })).toMatchObject({ kind: "ok", thread: "dur-new" })
  expect(c.opened[0]?.jsonSchema).toEqual(SCHEMA)
  const refused = await c.create({ thread: "dur-new", json_schema: SCHEMA })
  expect(refused).toMatchObject({
    kind: "error",
    error: { code: "invalid_arguments", details: { fields: ["json_schema"] } },
  })
  expect(c.opened).toHaveLength(1)
})

test.each([
  { answer: 'Done.\n```json\n{"count": 2}\n```', stop: "stop", turn: { structured_output: { count: 2 } } },
  { answer: '```json\n{"count": 9}\n```\nthen\n```json\n{"count": \n```', stop: "stop", error: /no valid JSON value/ },
  { answer: '{"count": 0}', stop: "stop", error: /\/count/ },
  { answer: '{"count": 1, "extra": true}', stop: "stop", error: /does not satisfy json_schema/ },
  { answer: "", stop: "error", error: /without an answer \(error\)/ },
])(
  "#given a session created with json_schema #when a turn ends with $answer #then thread_read reports its result",
  async ({ answer, stop, turn, error }) => {
    const s = sessionSide({ [JSON_SCHEMA_CONTEXT_KEY]: JSON.stringify(SCHEMA) })
    await s.start()
    const instructions = await s.instructions()
    expect(instructions.startsWith("BASE")).toBe(true)
    expect(instructions).toContain(STRUCTURED_OUTPUT_ASK)
    expect(instructions).toContain(JSON.stringify(SCHEMA, null, 2))
    await s.answer(answer, stop)
    const read = await readThroughTool(s.entries)
    if (read.kind !== "ok" || !("items" in read)) throw new Error(JSON.stringify(read))
    if (turn !== undefined) expect(read.turn).toEqual(turn)
    else expect((read.turn as { structured_error?: string } | undefined)?.structured_error).toMatch(error)
  },
)

test("#given a session with an ended structured turn #when a newer turn has started #then thread_read reports no result until it ends, and a restart keeps the schema", async () => {
  const s = sessionSide({ [JSON_SCHEMA_CONTEXT_KEY]: JSON.stringify(SCHEMA) })
  await s.start()
  await s.answer('{"count": 3}')
  s.entries.push({ type: "message", message: { role: "user", content: "again" } })
  const running = await readThroughTool(s.entries)
  expect(running).toMatchObject({ kind: "ok" })
  expect((running as { turn?: unknown }).turn).toBeUndefined()
  const restarted = sessionSide({}, s.entries)
  await restarted.start()
  expect(await restarted.instructions()).toContain(JSON.stringify(SCHEMA, null, 2))
  expect(
    restarted.entries.filter((entry) => (entry as { customType?: string }).customType === JSON_SCHEMA_ENTRY),
  ).toHaveLength(1)
})

test("#given a session created without json_schema #when a turn runs and ends #then nothing is recorded, its instructions are unchanged, and thread_read has no turn", async () => {
  const s = sessionSide({})
  await s.start()
  expect(await s.instructions()).toBe("BASE")
  await s.answer('{"count": 2}')
  expect(s.entries.filter((entry) => (entry as { type?: string }).type === "custom")).toEqual([])
  const read = await readThroughTool(s.entries)
  expect(read).toMatchObject({ kind: "ok" })
  expect((read as { turn?: unknown }).turn).toBeUndefined()
})
