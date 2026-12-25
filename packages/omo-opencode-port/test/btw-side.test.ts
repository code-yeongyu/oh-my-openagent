// given / when / then
import { describe, expect, test } from "bun:test"
import type { HostClient } from "../src/kernel/host-types.ts"
import type { FeatureContext, PromptGatePort } from "../src/kernel/micro-feature.ts"
import {
  BTW_BOUNDARY_SENTINEL,
  BTW_DELEGATION_TOOLS,
  BTW_PARENT_MAX_BYTES,
  BTW_PARENT_MAX_MESSAGES,
  BTW_SIDE_METADATA_KEY,
  boundarySnapshotText,
  buildBtwSideCreateBody,
  createBtwSideFeature,
  isSideSession,
  parseBtwSideMeta,
  unwrapSessionMessages,
  type BtwSideMeta,
} from "../src/features/btw-side.ts"

type Handler = (...args: unknown[]) => Promise<unknown>

const SIDE_META: BtwSideMeta = { version: 1, parent_session_id: "parent-1", boundary_message_id: "msg-3" }

function hostMessage(id: string, role: string, text: string): Record<string, unknown> {
  return { info: { id, role }, parts: [{ type: "text", text }] }
}

function fakeInjector(): PromptGatePort {
  return {
    async inject() { return { status: "dispatched" } },
    async isActive() { return false },
  }
}

interface FakeClientOptions {
  sessions?: Record<string, unknown>
  parentMessages?: unknown
  getThrowsFor?: Set<string>
  messagesThrows?: boolean
}

function fakeClient(opts: FakeClientOptions): HostClient & { getCalls: string[]; messageCalls: string[] } {
  const getCalls: string[] = []
  const messageCalls: string[] = []
  const client: HostClient & { getCalls: string[]; messageCalls: string[] } = {
    getCalls,
    messageCalls,
    session: {
      async prompt() { return {} },
      async promptAsync() { return {} },
      async abort() { return {} },
      async messages(input) {
        messageCalls.push(input.path.id)
        if (opts.messagesThrows) throw new Error("parent gone")
        return { data: opts.parentMessages ?? [] }
      },
      async get(input) {
        getCalls.push(input.path.id)
        if (opts.getThrowsFor?.has(input.path.id)) throw new Error("lookup failed")
        return opts.sessions?.[input.path.id] ?? {}
      },
    },
  }
  return client
}

function fakeCtx(client: HostClient): FeatureContext {
  const store = new Map<string, unknown>()
  return {
    log: () => undefined,
    location: { directory: "/tmp/btw-side-test", worktree: "/tmp/btw-side-test" },
    options: {},
    config: {},
    client,
    storage: {
      async get(key) { return store.get(key) },
      async set(key, value) { store.set(key, value) },
      async delete(key) { store.delete(key) },
    },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/data", projectDir: "/tmp/btw-side-test" },
    injector: fakeInjector(),
    services: new Map(),
    deferStartupWork: () => undefined,
  }
}

function handlerFrom(registration: { hooks?: Array<{ slot: string; handler: unknown }> }, slot: string): Handler {
  const hook = registration.hooks?.find((h) => h.slot === slot)
  if (!hook) throw new Error(`no hook registered for slot ${slot}`)
  return hook.handler as Handler
}

async function setup(opts: FakeClientOptions) {
  const client = fakeClient(opts)
  const registration = await createBtwSideFeature().init(fakeCtx(client))
  return {
    client,
    registration,
    inject: handlerFrom(registration, "request.context.rawMessages"),
    guard: handlerFrom(registration, "tool.before"),
  }
}

function sideSessionRecord(): Record<string, unknown> {
  return { id: "side-1", metadata: { [BTW_SIDE_METADATA_KEY]: SIDE_META } }
}

describe("btw-side metadata parsing", () => {
  describe("#given nested metadata variants #when parseBtwSideMeta runs #then each shape parses", () => {
    test("#then top level metadata parses", () => {
      expect(parseBtwSideMeta(sideSessionRecord())).toEqual(SIDE_META)
    })

    test("#then info nested metadata parses", () => {
      expect(parseBtwSideMeta({ info: { metadata: { [BTW_SIDE_METADATA_KEY]: SIDE_META } } })).toEqual(SIDE_META)
    })

    test("#then data wrapped session parses", () => {
      expect(parseBtwSideMeta({ data: sideSessionRecord() })).toEqual(SIDE_META)
    })

    test("#then the meta record itself parses and absent boundary becomes null", () => {
      expect(parseBtwSideMeta({ version: 1, parent_session_id: "p-9" })).toEqual({
        version: 1,
        parent_session_id: "p-9",
        boundary_message_id: null,
      })
    })

    test("#then JSON string metadata parses", () => {
      const session = { metadata: JSON.stringify({ [BTW_SIDE_METADATA_KEY]: SIDE_META }) }
      expect(parseBtwSideMeta(session)).toEqual(SIDE_META)
    })

    test("#then camelCase keys parse", () => {
      const meta = { version: 1, parentSessionId: "p-2", boundaryMessageId: "b-2" }
      expect(parseBtwSideMeta({ metadata: { [BTW_SIDE_METADATA_KEY]: meta } })).toEqual({
        version: 1,
        parent_session_id: "p-2",
        boundary_message_id: "b-2",
      })
    })
  })

  describe("#given absent or malformed metadata #when parseBtwSideMeta runs #then undefined", () => {
    test("#then absent metadata is undefined and not a side session", () => {
      expect(parseBtwSideMeta({ id: "main-1" })).toBeUndefined()
      expect(parseBtwSideMeta(undefined)).toBeUndefined()
      expect(parseBtwSideMeta(null)).toBeUndefined()
      expect(isSideSession({ id: "main-1" })).toBe(false)
    })

    test("#then wrong version is undefined", () => {
      const meta = { version: 2, parent_session_id: "p", boundary_message_id: null }
      expect(parseBtwSideMeta({ metadata: { [BTW_SIDE_METADATA_KEY]: meta } })).toBeUndefined()
    })

    test("#then missing or empty parent is undefined", () => {
      expect(parseBtwSideMeta({ metadata: { [BTW_SIDE_METADATA_KEY]: { version: 1, boundary_message_id: null } } })).toBeUndefined()
      const emptyParent = { version: 1, parent_session_id: "", boundary_message_id: null }
      expect(parseBtwSideMeta({ metadata: { [BTW_SIDE_METADATA_KEY]: emptyParent } })).toBeUndefined()
    })

    test("#then non string boundary is undefined", () => {
      const meta = { version: 1, parent_session_id: "p", boundary_message_id: 42 }
      expect(parseBtwSideMeta({ metadata: { [BTW_SIDE_METADATA_KEY]: meta } })).toBeUndefined()
    })

    test("#then a side session record is detected", () => {
      expect(isSideSession(sideSessionRecord())).toBe(true)
    })
  })
})

describe("btw-side create body", () => {
  describe("#given create inputs #when buildBtwSideCreateBody runs #then the body shape is V1 session create", () => {
    test("#then defaults: BTW title, null boundary, metadata key, no host parentID", () => {
      const body = buildBtwSideCreateBody({ parentSessionID: "parent-1" })
      expect(body).toEqual({
        title: "BTW",
        metadata: {
          omo_btw_side: { version: 1, parent_session_id: "parent-1", boundary_message_id: null },
        },
      })
      expect("parentID" in body).toBe(false)
    })

    test("#then explicit title, boundary, agent and model pass through", () => {
      const body = buildBtwSideCreateBody({
        parentSessionID: "parent-1",
        boundaryMessageID: "msg-3",
        agent: "sisyphus",
        model: { id: "gpt-x", providerID: "openai" },
        title: "BTW · region?",
      })
      expect(body.title).toBe("BTW · region?")
      expect(body.agent).toBe("sisyphus")
      expect(body.model).toEqual({ id: "gpt-x", providerID: "openai" })
      expect(body.metadata.omo_btw_side.boundary_message_id).toBe("msg-3")
    })
  })
})

describe("btw-side boundary snapshot budget", () => {
  describe("#given parent messages #when boundarySnapshotText runs #then caps and boundary selection hold", () => {
    test("#then constants match the audited budget", () => {
      expect(BTW_PARENT_MAX_MESSAGES).toBe(64)
      expect(BTW_PARENT_MAX_BYTES).toBe(65536)
      expect(BTW_BOUNDARY_SENTINEL).toBe("<omo-btw-boundary>")
    })

    test("#then 100 messages are capped to the newest 64 ending at the boundary", () => {
      const messages = Array.from({ length: 100 }, (_, i) => hostMessage(`m-${i}`, "user", `turn-${i}`))
      const text = boundarySnapshotText(messages, "m-99")
      expect(text.startsWith("<omo-btw-boundary>")).toBe(true)
      expect(text).toContain("turn-99")
      expect(text).toContain("turn-36")
      expect(text).not.toContain("turn-35")
      expect(text).not.toContain("turn-0 ")
      const copies = text.split("\n").filter((line) => line.startsWith("user: turn-")).length
      expect(copies).toBe(64)
    })

    test("#then byte budget stops the walk before older messages", () => {
      const filler = "x".repeat(3000)
      const messages = Array.from({ length: 40 }, (_, i) => hostMessage(`m-${i}`, "assistant", `chunk-${i}-${filler}`))
      const text = boundarySnapshotText(messages, null, { maxBytes: 16 * 1024 })
      expect(text).toContain("chunk-39-")
      expect(text).not.toContain("chunk-0-")
      const copiedBytes = text.split("\n").filter((line) => line.startsWith("assistant: chunk-")).join("\n").length
      expect(copiedBytes).toBeLessThanOrEqual(16 * 1024)
    })

    test("#then per message text is trimmed with a marker", () => {
      const messages = [hostMessage("m-0", "user", "y".repeat(9000))]
      const text = boundarySnapshotText(messages, null)
      expect(text).toContain("trimmed to fit the side budget")
      const line = text.split("\n").find((l) => l.startsWith("user: yyy")) ?? ""
      expect(line.length).toBeLessThan(9000)
    })

    test("#then boundary in the middle ends the snapshot at the boundary", () => {
      const messages = Array.from({ length: 20 }, (_, i) => hostMessage(`m-${i}`, "user", `mark-${i}`))
      const text = boundarySnapshotText(messages, "m-9")
      expect(text).toContain("mark-9")
      expect(text).not.toContain("mark-10")
      expect(text).not.toContain("mark-19")
    })

    test("#then boundary equal to the newest message is included", () => {
      const messages = [hostMessage("m-0", "user", "first"), hostMessage("m-1", "assistant", "latest answer")]
      const text = boundarySnapshotText(messages, "m-1")
      expect(text).toContain("latest answer")
      expect(text).toContain("first")
    })

    test("#then missing boundary falls back to ending at the newest message", () => {
      const messages = [hostMessage("m-0", "user", "first"), hostMessage("m-1", "assistant", "newest here")]
      const text = boundarySnapshotText(messages, "m-gone")
      expect(text).toContain("newest here")
    })

    test("#then null boundary also ends at the newest message and host content shapes read", () => {
      const messages = [
        { role: "user", content: [{ type: "text", text: "content shape one" }] },
        { role: "assistant", content: "content shape two" },
      ]
      const text = boundarySnapshotText(messages, null)
      expect(text).toContain("content shape one")
      expect(text).toContain("assistant: content shape two")
    })

    test("#then empty input still emits the framed block", () => {
      const text = boundarySnapshotText([], null)
      expect(text.startsWith("<omo-btw-boundary>")).toBe(true)
      expect(text).toContain("read only context")
    })
  })
})

describe("btw-side injector", () => {
  describe("#given a side session #when the raw context handler runs #then a boundary snapshot is prepended once", () => {
    test("#then the system snapshot lands at index 0 and a second run is a no-op", async () => {
      const { inject } = await setup({
        sessions: { "side-1": sideSessionRecord() },
        parentMessages: [
          hostMessage("msg-1", "user", "the region is eu-west-3"),
          hostMessage("msg-2", "assistant", "noted"),
          hostMessage("msg-3", "user", "ship it"),
          hostMessage("msg-4", "assistant", "after the boundary must not leak"),
        ],
      })
      const input: Record<string, unknown> = {
        sessionID: "side-1",
        messages: [{ role: "user", content: [{ type: "text", text: "which region did I mention?" }] }],
      }
      await inject(input, {})
      const messages = input["messages"] as Array<Record<string, unknown>>
      expect(messages.length).toBe(2)
      expect(messages[0]?.["role"]).toBe("system")
      const block = (messages[0]?.["content"] as Array<Record<string, unknown>>)[0]?.["text"] as string
      expect(block.startsWith("<omo-btw-boundary>")).toBe(true)
      expect(block).toContain("the region is eu-west-3")
      expect(block).toContain("ship it")
      expect(block).not.toContain("after the boundary must not leak")

      await inject(input, {})
      const after = input["messages"] as unknown[]
      expect(after.length).toBe(2)
    })

    test("#then V2 shaped parent messages (role plus content parts) snapshot too", async () => {
      const { inject } = await setup({
        sessions: { "side-1": sideSessionRecord() },
        parentMessages: [{ role: "user", content: [{ type: "text", text: "v2 canary text" }] }],
      })
      const input: Record<string, unknown> = { sessionID: "side-1", messages: [] }
      await inject(input, {})
      const messages = input["messages"] as Array<Record<string, unknown>>
      const block = (messages[0]?.["content"] as Array<Record<string, unknown>>)[0]?.["text"] as string
      expect(block).toContain("v2 canary text")
    })
  })

  describe("#given a normal session or a failing parent fetch #when the injector runs #then messages stay untouched", () => {
    test("#then non side sessions are not modified", async () => {
      const { inject, client } = await setup({
        sessions: { "main-1": { id: "main-1" } },
        parentMessages: [hostMessage("m-0", "user", "secret parent text")],
      })
      const original = [{ role: "user", content: [{ type: "text", text: "hello main" }] }]
      const input: Record<string, unknown> = { sessionID: "main-1", messages: original.map((m) => structuredClone(m)) }
      await inject(input, {})
      expect(input["messages"]).toEqual(original)
      expect(client.messageCalls).toEqual([])
    })

    test("#then parent fetch failure skips injection without throwing", async () => {
      const { inject } = await setup({
        sessions: { "side-1": sideSessionRecord() },
        messagesThrows: true,
      })
      const input: Record<string, unknown> = {
        sessionID: "side-1",
        messages: [{ role: "user", content: [{ type: "text", text: "q" }] }],
      }
      await expect(inject(input, {})).resolves.toBeUndefined()
      expect((input["messages"] as unknown[]).length).toBe(1)
    })

    test("#then metadata lookup failure leaves messages untouched", async () => {
      const { inject } = await setup({ getThrowsFor: new Set(["side-1"]) })
      const input: Record<string, unknown> = { sessionID: "side-1", messages: [] }
      await expect(inject(input, {})).resolves.toBeUndefined()
      expect(input["messages"]).toEqual([])
    })
  })
})

describe("btw-side delegation guard", () => {
  describe("#given the tool.before guard #when tools run in side and main sessions #then delegation is blocked only in the side", () => {
    test("#then the audited delegation list is blocked in a side session", async () => {
      const { guard } = await setup({ sessions: { "side-1": sideSessionRecord() } })
      for (const tool of BTW_DELEGATION_TOOLS) {
        await expect(guard({ tool, sessionID: "side-1" }, { args: {} })).rejects.toThrow("BTW side conversations cannot delegate work.")
      }
    })

    test("#then the exact audited list is exposed", () => {
      expect([...BTW_DELEGATION_TOOLS]).toEqual([
        "task",
        "call_omo_agent",
        "team_create",
        "team_send_message",
        "team_task_create",
        "team_task_update",
        "team_shutdown_request",
        "team_approve_shutdown",
        "team_reject_shutdown",
        "team_delete",
      ])
    })

    test("#then delegation tools pass in a normal session", async () => {
      const { guard } = await setup({ sessions: { "main-1": { id: "main-1" } } })
      await expect(guard({ tool: "task", sessionID: "main-1" }, { args: {} })).resolves.toBeUndefined()
      await expect(guard({ tool: "team_create", sessionID: "main-1" }, { args: {} })).resolves.toBeUndefined()
    })

    test("#then non delegation tools pass in a side session without a lookup", async () => {
      const { guard, client } = await setup({ sessions: { "side-1": sideSessionRecord() } })
      await expect(guard({ tool: "read", sessionID: "side-1" }, { args: {} })).resolves.toBeUndefined()
      expect(client.getCalls).toEqual([])
    })

    test("#then session lookup failure fails open", async () => {
      const { guard } = await setup({ getThrowsFor: new Set(["side-1"]) })
      await expect(guard({ tool: "task", sessionID: "side-1" }, { args: {} })).resolves.toBeUndefined()
    })
  })
})

describe("btw-side feature shape", () => {
  describe("#given the factory #when inspected #then name, provides and claims match the contract", () => {
    test("#then name is btw-side with no provides and a /side command claim", () => {
      const feature = createBtwSideFeature()
      expect(feature.name).toBe("btw-side")
      expect(feature.provides).toEqual([])
      expect(feature.claims).toEqual({ commands: ["/side"] })
    })

    test("#then hooks register the raw context slot in open mode and the guard slot in guard mode", async () => {
      const { registration } = await setup({})
      const hooks = registration.hooks ?? []
      const raw = hooks.find((h) => h.slot === "request.context.rawMessages")
      const guard = hooks.find((h) => h.slot === "tool.before")
      expect(raw?.mode).toBe("open")
      expect(guard?.mode).toBe("guard")
    })

    test("#then unwrapSessionMessages accepts bare, data and messages wrappers", () => {
      expect(unwrapSessionMessages([1, 2])).toEqual([1, 2])
      expect(unwrapSessionMessages({ data: [3] })).toEqual([3])
      expect(unwrapSessionMessages({ messages: [4] })).toEqual([4])
      expect(unwrapSessionMessages({ data: "nope" })).toEqual([])
      expect(unwrapSessionMessages(undefined)).toEqual([])
    })
  })
})
