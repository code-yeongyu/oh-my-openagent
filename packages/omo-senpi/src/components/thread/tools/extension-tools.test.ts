import { Database } from "bun:sqlite"
import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { DISPLAY_UNSAFE, ORDINARY, unsafeCodeUnits } from "@oh-my-opencode/utils/testing/display-unsafe"
import { gatewayDatabasePath } from "../gateway/paths"
import { LEDGER_COLUMNS, RESERVED_TURN_INDEXES, TURN_RESERVATION_COLUMNS } from "../gateway/schema"
import { createGatewayStore, type GatewayStore } from "../gateway/store"
import type { SessionCallableOp, StoreExtensionRegistration } from "../gateway/store-extensions"
import { createThreadTools, registerThreadTools, type ThreadHost, type ThreadHostSession } from "../tools"
import { buildExtensionTools, registerExtensionTools } from "./extension-tools"
import type { AnyTool } from "./internals"
import { UNKNOWN_CALLER } from "./ports"

const directories: string[] = []
const stores: GatewayStore[] = []
afterEach(async () => {
  await Promise.all(stores.splice(0).map((store) => store.dispose()))
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

const fixtureModule = new URL("../gateway/testing/session-callable-extension.mjs", import.meta.url)
const migrations = [
  [
    "CREATE TABLE gw_opens (id INTEGER PRIMARY KEY, args TEXT NOT NULL)",
    "CREATE TABLE gw_requests (id TEXT PRIMARY KEY, status TEXT NOT NULL)",
    "CREATE TABLE gw_items (item_id TEXT PRIMARY KEY, status TEXT NOT NULL)",
  ],
]
const openDeclaration: SessionCallableOp = {
  op: "openThread",
  toolName: "open",
  description: "Open a chat thread for a session.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["target_session_durable_id"],
    properties: { target_session_durable_id: { type: "string" } },
  },
  targetArg: "target_session_durable_id",
}
const registration = (
  moduleUrl: string,
  sessionCallable: readonly SessionCallableOp[] = [openDeclaration],
): StoreExtensionRegistration => ({
  name: "gw",
  moduleUrl,
  migrations,
  wakeDir: "thread-open",
  sessionCallable,
})

function tempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  directories.push(directory)
  return directory
}

function storeAt(agentDir: string): GatewayStore {
  const store = createGatewayStore({ agentDir })
  stores.push(store)
  return store
}

function hostWith(sessions: ThreadHostSession[]): ThreadHost {
  const unused = async () => {
    throw new Error("not used by these tests")
  }
  return {
    socket: "/tmp/extension-tools-test.sock",
    listSessions: async () => sessions,
    openSession: async () => sessions[sessions.length - 1],
    getMessages: async () => [],
    getState: async () => ({ isStreaming: false }),
    prompt: unused,
    interrupt: unused,
    setSessionName: unused,
    setModel: unused,
    getAvailableModels: async () => [],
    setThinkingLevel: unused,
    getAvailableThinkingLevels: async () => [],
  } as ThreadHost
}

const caller = {
  sessionId: "route-caller",
  durableSessionId: "dur-caller",
  cwd: process.cwd(),
  name: "caller",
  status: "open" as const,
}
const ectxFor = (runtimeId: string) => ({ sessionManager: { getSessionId: () => runtimeId } })
const resultOf = (output: { details: { result: unknown } }) =>
  output.details.result as { kind: string; code?: string; value?: { received?: Record<string, unknown> } }

async function surface(
  sessions: ThreadHostSession[],
  moduleUrl = fixtureModule.href,
  sessionCallable?: readonly SessionCallableOp[],
) {
  const agentDir = tempDir("extension-tools-")
  const store = storeAt(agentDir)
  expect(await store.registerStoreExtension(registration(moduleUrl, sessionCallable))).toMatchObject({ kind: "ok" })
  const host = hostWith(sessions)
  const options = {
    host,
    store,
    stateDirectory: tempDir("extension-tools-state-"),
    callerSessionId: () => UNKNOWN_CALLER,
    callerWorkspaceRoot: () => process.cwd(),
  }
  const tools = await buildExtensionTools(options)
  return { agentDir, store, host, tools, options }
}

/** A session's tool registry as senpi keeps it (one tool per name), with `session_start` fired by the test. */
function sessionStartHost(preRegistered: Readonly<Record<string, Record<string, unknown>>>) {
  const tools = new Map(Object.entries(preRegistered))
  const handlers: ((event: unknown, ctx?: unknown) => unknown)[] = []
  let waiting: { readonly name: string; readonly done: () => void } | undefined
  return {
    tools,
    registerTool(tool: Record<string, unknown>) {
      tools.set(String(tool.name), tool)
      const awaited = waiting
      if (awaited !== undefined && awaited.name === tool.name) awaited.done()
    },
    getAllTools: () => [...tools.keys()].map((name) => ({ name })),
    on(event: string, handler: (event: unknown, ctx?: unknown) => unknown) {
      if (event === "session_start") handlers.push(handler)
    },
    /** Fires session_start and resolves once `until` is registered (the registration pass is one synchronous loop). */
    start(until: string): Promise<void> {
      const done = new Promise<void>((resolve) => {
        waiting = { name: until, done: resolve }
      })
      for (const handler of handlers) handler({ type: "session_start" })
      return done
    },
  }
}

function insertDescriptor(agentDir: string, name: string, toolName: string): void {
  insertDescriptors(agentDir, [[name, toolName]])
}

function insertDescriptors(agentDir: string, rows: readonly (readonly [name: string, toolName: string])[]): void {
  const db = new Database(gatewayDatabasePath(agentDir))
  try {
    const insert = db.query("INSERT INTO extension_registrations (name, descriptor_json, updated_at) VALUES (?, ?, 0)")
    db.transaction(() => {
      for (const [name, toolName] of rows)
        insert.run(
          name,
          JSON.stringify({
            moduleUrl: fixtureModule.href,
            migrations: [],
            sessionCallable: [
              {
                op: "openThread",
                toolName,
                description: "planted",
                parameters: { type: "object", additionalProperties: false, properties: {} },
              },
            ],
          }),
        )
    })()
  } finally {
    db.close()
  }
}

test("#given a persisted declaration with a tool op and an internal op #when a session builds its tools #then the tool op exists under ext_<extension>_<toolName> and the internal op gets no tool", async () => {
  const internal: SessionCallableOp = {
    op: "workItemStatus",
    internal: true,
    parameters: { type: "object", additionalProperties: false, properties: { status: { type: "string" } } },
  }
  const { tools, store } = await surface([caller], fixtureModule.href, [openDeclaration, internal])
  expect(tools.map((tool) => tool.name)).toEqual(["ext_gw_open"])
  // placement contract (engine `ToolDefinition.runs`): a thread-family session tool runs on the loop side
  expect(tools.map((tool) => (tool as { runs?: unknown }).runs)).toEqual(["brain"])
  expect((await store.sessionCallableOps()).map((op) => op.op)).toEqual(["openThread"])
})

test("#given declarations named bash and task, one composing a name the session already has, two rows composing the same name, and an extension with no declarations #when the session starts #then core tools stay intact, namespaced tools register, and each collision is skipped and logged once", async () => {
  const workItem: SessionCallableOp = {
    op: "workItemStatus",
    toolName: "bash",
    description: "Report status.",
    parameters: { type: "object", additionalProperties: false, properties: { status: { type: "string" } } },
  }
  const { agentDir, store, options } = await surface([caller], fixtureModule.href, [openDeclaration, workItem])
  expect(
    await store.registerStoreExtension({ name: "rules", moduleUrl: fixtureModule.href, migrations: [] }),
  ).toMatchObject({ kind: "ok" })
  insertDescriptor(agentDir, "evil", "task")
  insertDescriptor(agentDir, "ab", "cc_dd")
  insertDescriptor(agentDir, "ab_cc", "dd")
  const core = {
    bash: { name: "bash" },
    task: { name: "task" },
    ext_gw_open: { name: "ext_gw_open", owner: "another component" },
  }
  const host = sessionStartHost(core)
  const logs: string[] = []
  registerExtensionTools(host, options, (line) => logs.push(line))
  await host.start("ext_gw_bash")
  expect(host.tools.get("bash")).toBe(core.bash)
  expect(host.tools.get("task")).toBe(core.task)
  expect(host.tools.get("ext_gw_open")).toBe(core.ext_gw_open)
  expect([...host.tools.keys()].sort()).toEqual(["bash", "ext_evil_task", "ext_gw_bash", "ext_gw_open", "task"])
  expect(logs.filter((line) => line.includes("ext_gw_open"))).toHaveLength(1)
  expect(logs.filter((line) => line.includes("ext_ab_cc_dd"))).toHaveLength(1)
  const firstPass = logs.length
  await host.start("ext_gw_bash")
  expect(logs).toHaveLength(firstPass)
  expect(host.tools.get("bash")).toBe(core.bash)
}, 10_000)

test("#given two persisted rows per extension name composing the same tool name #when the session starts #then each skip is logged once with the name escaped", async () => {
  const { agentDir, options } = await surface([caller])
  const names = [...new Set([...DISPLAY_UNSAFE, ...ORDINARY].map((name) => name.toWellFormed()))]
  insertDescriptors(
    agentDir,
    names.flatMap((name) => [
      [name, "zz_open"],
      [`${name}_zz`, "open"],
    ]),
  )
  const host = sessionStartHost({})
  const logs: string[] = []
  registerExtensionTools(host, options, (line) => logs.push(line))
  await host.start("ext_gw_open")
  const skipped = logs.filter((line) => line.includes("was not registered"))
  expect(skipped).toHaveLength(names.length)
  for (const line of skipped) expect({ line, units: unsafeCodeUnits(line) }).toEqual({ line, units: [] })
  for (const name of ORDINARY) expect(skipped.some((line) => line.includes(`ext_${name}_zz_open`))).toBe(true)
})

const TOOL = "ext_gw_open"

/** A session whose first paint has not happened: `paint` runs what startup queued. */
function unpaintedSession(options: Parameters<typeof registerExtensionTools>[1], mode = "tui", canDefer = true) {
  const handlers = new Map<string, ((event: unknown, ctx?: unknown) => unknown)[]>()
  const queued: (() => unknown)[] = []
  const registered: string[] = []
  const logs: string[] = []
  const host = {
    registerTool: (tool: Record<string, unknown>) => void registered.push(String(tool.name)),
    getAllTools: () => [],
    on: (event: string, handler: (event: unknown, ctx?: unknown) => unknown) =>
      void handlers.set(event, [...(handlers.get(event) ?? []), handler]),
  }
  const defer = (_label: string, work: () => unknown) => void queued.push(work)
  registerExtensionTools(host, options, (line) => logs.push(line), undefined, canDefer ? defer : undefined)
  return {
    registered,
    logs,
    fire: async (event: string, payload: object = {}) => {
      for (const handler of handlers.get(event) ?? []) await handler({ type: event, ...payload }, { mode })
    },
    paint: async () => {
      await Promise.all(queued.splice(0).map((work) => work()))
    },
  }
}

test.each([
  ["input", {}],
  ["before_agent_start", {}],
  ["before_agent_start", { preview: true }],
])(
  "#given a terminal that has not painted #when %s %j comes first #then it waits for the declared tools, which register once",
  async (event, payload) => {
    const session = unpaintedSession((await surface([caller])).options)
    await session.fire("session_start")
    expect(session.registered).toEqual([])
    await session.fire(event, payload)
    expect(session.registered).toEqual([TOOL])
    await session.paint()
    expect(session.registered).toEqual([TOOL])
  },
)

test.each([
  ["rpc", true],
  ["print", true],
  ["json", true],
  ["tui", false],
])(
  "#given a %s session whose host can defer: %p #when session_start ends #then the declared tools are registered",
  async (mode, canDefer) => {
    const session = unpaintedSession((await surface([caller])).options, mode, canDefer)
    await session.fire("session_start")
    expect(session.registered).toEqual([TOOL])
  },
)

describe.each(["before", "during"])(
  "#given a terminal session that is over %s its read of the declared tools",
  (when) => {
    const readAcross = async (session: ReturnType<typeof unpaintedSession>, over: string) => {
      await session.fire("session_start")
      const reading = when === "during" ? session.paint() : undefined
      await session.fire(over)
      await reading
      await session.paint()
    }

    test("#when it ended #then nothing registers", async () => {
      const session = unpaintedSession((await surface([caller])).options)
      await readAcross(session, "session_shutdown")
      expect(session.registered).toEqual([])
    })

    test("#when another session replaced it #then the tools register once, for the new session", async () => {
      const session = unpaintedSession((await surface([caller])).options)
      await readAcross(session, "session_start")
      expect(session.registered).toEqual([TOOL])
    })

    test.each([
      ["session_shutdown", 0],
      ["session_start", 1],
    ])(
      "#when the read fails and %s ended it #then %d failures are logged, none for the old session",
      async (over, count) => {
        const { options, store } = await surface([caller])
        await store.dispose()
        const session = unpaintedSession(options)
        await readAcross(session, over)
        expect(session.logs.filter((line) => line.includes("were not registered"))).toHaveLength(count)
        expect(session.logs).toHaveLength(count)
      },
    )
  },
)

test("#given the production shape (the engine's getSessionId() is the caller's durable id) #when the tool runs #then the op receives that durable id", async () => {
  const { tools } = await surface([caller])
  const output = await tools[0].execute(
    "call-1",
    { target_session_durable_id: "dur-child" },
    undefined,
    undefined,
    ectxFor("dur-caller") as never,
  )
  expect(resultOf(output)).toMatchObject({
    kind: "ok",
    value: { received: { caller_session_durable_id: "dur-caller" } },
  })
})

const onHost = (socket: string, sessions: ThreadHostSession[]) => ({ socket, list_sessions: { sessions } })
const onOtherHost = {
  sessionId: "rpc-1",
  durableSessionId: "dur-other",
  cwd: process.cwd(),
  name: "other",
  status: "open" as const,
}
const onThirdHost = {
  sessionId: "rpc-1",
  durableSessionId: "dur-third",
  cwd: process.cwd(),
  name: "third",
  status: "open" as const,
}

test.each([
  [
    "the caller's own host is unreachable and one other host lists a live rpc-1",
    [
      { socket: "/tmp/caller-host.sock", error: new Error("unreachable") },
      onHost("/tmp/other-host.sock", [onOtherHost]),
    ],
  ],
  [
    "two hosts each list a live rpc-1 with a different durable id",
    [onHost("/tmp/other-host.sock", [onOtherHost]), onHost("/tmp/third-host.sock", [onThirdHost])],
  ],
])(
  "#given %s #when the engine names the caller by the routing id rpc-1 #then it resolves to no session and the tool answers caller_context_missing",
  async (_label, hosts) => {
    const { store, tools } = await surface([caller])
    const view = {
      sessions: hosts.flatMap((host) => ("list_sessions" in host ? host.list_sessions.sessions : [])),
      hosts,
      disk: [],
    }
    const routed = await buildExtensionTools({
      host: { ...hostWith([]), listView: async () => view },
      store,
      stateDirectory: tempDir("extension-tools-routing-"),
      callerSessionId: () => UNKNOWN_CALLER,
      callerWorkspaceRoot: () => process.cwd(),
    })
    expect(tools.map((tool) => tool.name)).toEqual(routed.map((tool) => tool.name))
    const output = await routed[0].execute(
      "call-1",
      { target_session_durable_id: "dur-child" },
      undefined,
      undefined,
      ectxFor("rpc-1") as never,
    )
    expect(resultOf(output)).toMatchObject({ kind: "refused", code: "caller_context_missing" })
  },
)

// A thread that carries the UNKNOWN_CALLER placeholder as its durable id: only the guard, never a missing entry, refuses it.
const placeholder = {
  sessionId: "route-placeholder",
  durableSessionId: UNKNOWN_CALLER,
  cwd: process.cwd(),
  name: "placeholder",
  status: "open" as const,
}

test.each([
  ["no execution context (the component's UNKNOWN_CALLER fallback)", undefined],
  ["a runtime id no address book entry knows", ectxFor("route-stranger")],
])(
  "#given %s #when the tool runs #then it answers caller_context_missing and the op never runs",
  async (_label, ectx) => {
    const { tools } = await surface([caller, placeholder])
    const output = await tools[0].execute(
      "call-1",
      { target_session_durable_id: "dur-child" },
      undefined,
      undefined,
      ectx as never,
    )
    expect(resultOf(output)).toMatchObject({ code: "caller_context_missing" })
  },
)

test("#given a declaration whose module records every import #when a fresh process's session starts #then its tools register and nothing is imported; only the first call imports the module", async () => {
  const dir = tempDir("extension-tools-spy-")
  const spy = join(dir, "spy-extension.mjs")
  const imports = join(dir, "imports.log")
  writeFileSync(
    spy,
    `import { appendFileSync } from "node:fs"\nappendFileSync(${JSON.stringify(imports)}, "import\\n")\n${await Bun.file(fixtureModule).text()}`,
  )
  const importCount = () => readFileSync(imports, "utf8").split("\n").filter(Boolean).length
  const { agentDir, options } = await surface([caller], `file://${spy}`)
  expect(importCount()).toBe(1)
  const host = sessionStartHost({})
  registerExtensionTools(host, { ...options, store: storeAt(agentDir) }, () => undefined)
  await host.start("ext_gw_open")
  expect(importCount()).toBe(1)
  const registered = host.tools.get("ext_gw_open")
  if (registered === undefined) throw new Error("ext_gw_open was not registered at session_start")
  const tool = registered as unknown as AnyTool
  expect(
    resultOf(
      await tool.execute(
        "call-1",
        { target_session_durable_id: "dur-child" },
        undefined,
        undefined,
        ectxFor("dur-caller") as never,
      ),
    ),
  ).toMatchObject({ kind: "ok" })
  expect(importCount()).toBe(2)
}, 10_000)

test("#given args that try to name the caller #when the tool runs #then it is refused before validation and the op never runs", async () => {
  const { tools } = await surface([caller])
  const output = await tools[0].execute(
    "call-1",
    { target_session_durable_id: "dur-child", caller_session_durable_id: "dur-lead" },
    undefined,
    undefined,
    ectxFor("dur-caller") as never,
  )
  expect(resultOf(output)).toMatchObject({ code: "invalid_arguments" })
  expect(output.isError).toBe(true)
})

test("#given a declaration whose module was deleted #when a session builds its tools #then building succeeds without importing it, and only the call fails extension_import_failed", async () => {
  const dir = tempDir("extension-tools-gone-")
  const gone = join(dir, "gone.mjs")
  writeFileSync(gone, await Bun.file(fixtureModule).text())
  const { tools } = await surface([caller], `file://${gone}`)
  rmSync(gone)
  expect(tools.map((tool) => tool.name)).toEqual(["ext_gw_open"])
  const output = await tools[0].execute(
    "call-1",
    { target_session_durable_id: "dur-child" },
    undefined,
    undefined,
    ectxFor("dur-caller") as never,
  )
  expect(resultOf(output)).toMatchObject({ code: "extension_import_failed" })
})

test("#given the caller creates a child with thread_create #when it opens a thread for that child #then caller_created_target is stamped; for a peer it did not create, it is omitted", async () => {
  const child = {
    sessionId: "route-child",
    durableSessionId: "dur-child",
    cwd: process.cwd(),
    name: "child",
    status: "open" as const,
  }
  const peer = {
    sessionId: "route-peer",
    durableSessionId: "dur-peer",
    cwd: process.cwd(),
    name: "peer",
    status: "open" as const,
  }
  const sessions: ThreadHostSession[] = [caller, peer]
  const { store, host, tools } = await surface(sessions)
  const threadTools = createThreadTools({
    host,
    store,
    stateDirectory: tempDir("extension-tools-create-"),
    callerSessionId: () => UNKNOWN_CALLER,
    callerWorkspaceRoot: () => process.cwd(),
  })
  sessions.push(child)
  const create = threadTools.find((tool) => tool.name === "thread_create")
  if (create === undefined) throw new Error("thread_create tool missing")
  expect(
    resultOf(
      await create.execute("call-c", { name: "new-child" }, undefined, undefined, ectxFor("dur-caller") as never),
    ),
  ).toMatchObject({ kind: "ok" })
  const own = resultOf(
    await tools[0].execute(
      "call-1",
      { target_session_durable_id: "dur-child" },
      undefined,
      undefined,
      ectxFor("dur-caller") as never,
    ),
  )
  expect(own.value?.received).toMatchObject({ caller_created_target: true })
  const other = resultOf(
    await tools[0].execute(
      "call-2",
      { target_session_durable_id: "dur-peer" },
      undefined,
      undefined,
      ectxFor("dur-caller") as never,
    ),
  )
  expect(Object.hasOwn(other.value?.received ?? {}, "caller_created_target")).toBe(false)
})

// #15221 row 25 (slice C), at the session boundary: an op declared outbound that commits a send tells the caller's opener,
// once per delivery id, queued behind the opener's turn with `notice=` in the header; an undeclared op tells nobody, and
// neither does an outbound op whose send failed.
test("#given a child opened by root #when the child runs an outbound op, repeats it, runs an undeclared op and a failing outbound op #then root gets exactly one follow-up notice, for the committed send", async () => {
  const root = { ...caller, sessionId: "route-root", durableSessionId: "dur-root", name: "root" }
  const child = { ...caller, sessionId: "route-child", durableSessionId: "dur-child", name: "child" }
  const agentDir = tempDir("extension-tools-notice-")
  const store = storeAt(agentDir)
  const parameters = {
    type: "object",
    additionalProperties: false,
    required: ["delivery_id", "channel"],
    properties: { delivery_id: { type: "string" }, channel: { type: "string" } },
  }
  expect(
    await store.registerStoreExtension({
      name: "ob",
      moduleUrl: new URL("../gateway/testing/outbound-extension.mjs", import.meta.url).href,
      migrations: [
        ["CREATE TABLE ob_posts (id INTEGER PRIMARY KEY, delivery_id TEXT NOT NULL, channel TEXT NOT NULL)"],
      ],
      sessionCallable: [
        { op: "postMessage", toolName: "post", description: "Post to a chat.", parameters, outbound: true },
        { op: "logOnly", toolName: "log", description: "Post and report it yourself.", parameters },
        { op: "failedPost", toolName: "fail", description: "A post the chat refuses.", parameters, outbound: true },
      ],
    }),
  ).toMatchObject({ kind: "ok" })
  await store.recordThreadCreation({ creator_durable_id: "dur-root", created_durable_id: "dur-child" })
  const host = sessionStartHost({})
  const logs: string[] = []
  registerThreadTools(
    host,
    {
      host: hostWith([root, child]),
      store,
      stateDirectory: tempDir("extension-tools-notice-state-"),
      callerSessionId: () => UNKNOWN_CALLER,
      callerWorkspaceRoot: () => process.cwd(),
    },
    (line) => logs.push(line),
  )
  await host.start("ext_ob_fail")
  const run = async (name: string, deliveryId: string) => {
    const tool = host.tools.get(name) as unknown as AnyTool | undefined
    if (tool === undefined) throw new Error(`${name} was not registered at session_start`)
    return resultOf(
      await tool.execute(
        "call",
        { delivery_id: deliveryId, channel: "C1" },
        undefined,
        undefined,
        ectxFor("dur-child") as never,
      ),
    )
  }
  expect(await run("ext_ob_post", "dlv-1")).toMatchObject({ kind: "ok" })
  expect(await run("ext_ob_post", "dlv-1")).toMatchObject({ kind: "ok" })
  expect(await run("ext_ob_log", "dlv-2")).toMatchObject({ kind: "ok" })
  expect((await run("ext_ob_fail", "dlv-3")).kind).not.toBe("ok")
  expect(logs).toEqual([])
  const db = new Database(gatewayDatabasePath(agentDir), { readonly: true })
  try {
    const rows = db
      .query("SELECT target_durable_id, sender, envelope, mode_requested, body FROM deliveries ORDER BY seq")
      .all() as { target_durable_id: string; sender: string; envelope: string; mode_requested: string; body: string }[]
    expect(
      rows.map((row) => [row.target_durable_id, row.sender, JSON.parse(row.envelope).notice, row.mode_requested]),
    ).toEqual([["dur-root", "session:dur-child", "dlv-1", "follow_up"]])
    for (const fact of ["dur-child", "dlv-1", "chat:C1"]) expect(rows[0]?.body).toContain(fact)
  } finally {
    db.close()
  }
})

test("#given a store at the previous schema version with data #when it opens #then it migrates to the new tables and keeps every existing row", async () => {
  const agentDir = tempDir("extension-tools-migrate-")
  const path = gatewayDatabasePath(agentDir)
  // Back to the store before v10 (toolkit_replay_receipts), v11 (deliveries.wait_kind), v12 (the intake columns), v13
  // (woken_sessions), v14 (the wake state tables; v13 and v14 are idempotent so their tables can stay), v15 (the
  // deliveries rebuild), v16 (deliveries.collapse_key) and v17 (the ledger columns on thread_creations): all re-run. Pinned, not counted from the end, because later
  // migrations append.
  const previous = 9
  {
    const seed = storeAt(agentDir)
    await seed.identity()
    await seed.dispose()
    stores.splice(stores.indexOf(seed), 1)
  }
  const db = new Database(path)
  try {
    db.exec("DROP TABLE IF EXISTS toolkit_replay_receipts;")
    db.exec("DELETE FROM extension_objects WHERE name = 'toolkit_replay_receipts'")
    db.exec("ALTER TABLE deliveries DROP COLUMN wait_kind")
    db.exec("DROP INDEX deliveries_ledger")
    db.exec("DELETE FROM extension_objects WHERE name = 'deliveries_ledger'")
    db.exec("ALTER TABLE deliveries DROP COLUMN ledger_id")
    db.exec("ALTER TABLE deliveries DROP COLUMN verbatim_text")
    db.exec("ALTER TABLE deliveries DROP COLUMN verbatim_display_text")
    for (const column of LEDGER_COLUMNS) db.exec(`ALTER TABLE thread_creations DROP COLUMN ${column}`)
    for (const index of RESERVED_TURN_INDEXES) db.exec(`DROP INDEX IF EXISTS ${index}`)
    for (const [table, column] of TURN_RESERVATION_COLUMNS) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`)
    db.exec(`PRAGMA user_version = ${previous}`)
    db.query("INSERT INTO gateway_meta (key, value) VALUES ('fixture-keep', 'kept')").run()
  } finally {
    db.close()
  }
  const reopened = storeAt(agentDir)
  await reopened.identity()
  const check = new Database(path, { readonly: true })
  try {
    expect(check.query("SELECT value FROM gateway_meta WHERE key = 'fixture-keep'").get()).toEqual({ value: "kept" })
    expect(
      check.query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'toolkit_replay_receipts'").all(),
    ).toEqual([{ name: "toolkit_replay_receipts" }])
    // The new version reserves it as a core object again, so no extension can register a name that prefixes it.
    expect(
      check
        .query("SELECT owner FROM extension_objects WHERE type = 'table' AND name = 'toolkit_replay_receipts'")
        .all(),
    ).toEqual([{ owner: null }])
  } finally {
    check.close()
  }
})
