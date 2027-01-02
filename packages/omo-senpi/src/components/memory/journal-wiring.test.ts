import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { rmSyncEfaultTolerant } from "./teardown.test-support"

import {
  buildIdentityPaths,
  FactsQueue,
  ReflectionReservationStore,
  serializeFactsPayload,
  resolveClaimReceipt,
  type FactsPayload,
  JournalLockTimeoutError,
  REDACTED_REASONING_TEXT,
  TranscriptJournal,
  type MemoryIdentityPaths,
  type TranscriptEntry,
} from "@oh-my-opencode/memory-core"

import { composeOmoSenpiExtension } from "../../extension/compose"
import { createMemoryComponent } from "./index"
import { followMemorySwitch } from "./session-binding"
import { componentContext, loadedMemoryConfig, memorySettings, MemoryFakeExtensionAPI } from "./memory.test-support"
import { SessionManager } from "../../senpi-test-runtime"
import { assistantMessage } from "./session-window.test-support"
import { createMemoryBinding, MEMORY_BINDING_CUSTOM_TYPE } from "./binding"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { stageDreamTranscript } from "./commands/dream-staging"
import { pendingConsentExchange } from "./consent-exchange"
import { computeUnreflectedVolume, computeUnreflectedVolumeFast, selectDreamConversations } from "./dream-selector"
import { payloadExchanges } from "./facts-record-tool"
import { createMemoryJournalWiring, projectSessionEntries } from "./journal-wiring"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0))
    rmSyncEfaultTolerant(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
})

function fixture(): { readonly paths: MemoryIdentityPaths; readonly root: string } {
  const root = mkdtempSync(join(tmpdir(), "omo-memory-journal-wiring-"))
  roots.push(root)
  return { root, paths: buildIdentityPaths(root, "agent-test") }
}

type ToolCallSpec = {
  readonly id: string
  readonly name: string
  readonly args?: Record<string, unknown>
}

type AssistantSpec = {
  readonly texts?: readonly string[]
  readonly thinkings?: readonly (string | { readonly redacted: true })[]
  readonly toolCalls?: readonly ToolCallSpec[]
  readonly errorMessage?: string
}

function userEntry(
  id: string,
  content: string | readonly Record<string, unknown>[],
  timestamp: unknown = 1,
): Record<string, unknown> {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-08-09T00:00:00.000Z",
    message: { role: "user", content, timestamp },
  }
}

function assistantEntry(id: string, spec: AssistantSpec): Record<string, unknown> {
  const content: Record<string, unknown>[] = []
  for (const text of spec.texts ?? []) content.push({ type: "text", text })
  for (const thinking of spec.thinkings ?? []) {
    content.push(
      typeof thinking === "string"
        ? { type: "thinking", thinking }
        : { type: "thinking", thinking: "", redacted: true },
    )
  }
  for (const call of spec.toolCalls ?? []) {
    content.push({ type: "toolCall", id: call.id, name: call.name, arguments: call.args ?? {} })
  }
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-08-09T00:00:01.000Z",
    message: {
      role: "assistant",
      content,
      stopReason: "stop",
      ...(spec.errorMessage === undefined ? {} : { errorMessage: spec.errorMessage }),
      timestamp: 2,
    },
  }
}

function toolResultEntry(id: string, toolCallId: string, text: string, isError = false): Record<string, unknown> {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-08-09T00:00:02.000Z",
    message: {
      role: "toolResult",
      toolCallId,
      toolName: "read",
      content: [{ type: "text", text }],
      isError,
      timestamp: 3,
    },
  }
}

function compactionEntry(id: string): Record<string, unknown> {
  return {
    type: "compaction",
    id,
    parentId: null,
    timestamp: "2026-08-09T00:00:03.000Z",
    summary: "summary",
    firstKeptEntryId: "u1",
    tokensBefore: 100,
  }
}

function sessionCtx(entries: readonly Record<string, unknown>[], sessionId = "session-alpha"): Record<string, unknown> {
  return {
    sessionManager: {
      getBranch: async () => entries,
      getSessionId: () => sessionId,
    },
  }
}

describe("memory journal wiring", () => {
  const pottery = "For all pottery catalogs from now on, alphabetize the glaze colors"
  async function startDisabled(manager: SessionManager, bootEnabled = false, flag = false) {
    const pi = new MemoryFakeExtensionAPI()
    let reads = 0
    const component = createMemoryComponent({
      loadConfig: () => loadedMemoryConfig(memorySettings({ enabled: flag || (bootEnabled && reads++ === 0) })),
      resolveCwd: () => manager.getCwd(),
    })
    if (flag) {
      pi.setFlag("omo-senpi-memory-disabled", true)
      await composeOmoSenpiExtension([component])(pi)
    } else component.register(pi, componentContext())
    await pi.dispatch("session_start", {}, { sessionManager: manager })
    for (const entry of pi.entries) manager.appendCustomEntry(entry.customType, entry.data)
    return pi.entries
  }

  test("a conversation without memory gets no marker", async () => {
    // given
    const { root } = fixture()
    const manager = SessionManager.create(root, join(root, "sessions"))
    manager.appendMessage({ role: "user", content: pottery, timestamp: 1 })
    manager.appendMessage(assistantMessage("Done."))
    // when
    const entries = await startDisabled(manager, true)
    manager.dispose()
    // then
    expect(entries).toEqual([])
  })

  // The conversation is on, goes back to an earlier point, and the person says one more thing there.
  test.each([
    { name: "off, back before the record", enabled: false, to: "start", kept: false },
    { name: "off, back, restarted", enabled: false, to: "start", restart: true, kept: false },
    { name: "off, back before the first message", enabled: false, to: "root", kept: false },
    { name: "off, an earlier message edited", enabled: false, to: "start", edit: true, kept: false },
    {
      name: "off, an earlier message edited with a label",
      enabled: false,
      to: "start",
      edit: true,
      label: true,
      kept: false,
    },
    { name: "off, the position reset after the event", enabled: false, to: "start", reset: true, kept: false },
    { name: "on, back into the part that was off", enabled: true, to: "off", kept: true },
    {
      name: "on, back to an answer given while off in the same run",
      enabled: true,
      to: "off",
      sameRun: true,
      kept: true,
    },
    { name: "on, a message of the off part edited", enabled: true, to: "off", edit: true, kept: true },
    {
      name: "on, a message of the off part edited with a label",
      enabled: true,
      to: "off",
      edit: true,
      label: true,
      kept: true,
    },
    { name: "on, back before the first message", enabled: true, to: "root", kept: true },
  ])(
    "the memory switch follows a move ($name)",
    async ({ enabled, to, restart, edit, label, reset, sameRun, kept }) => {
      // given
      const { root, paths } = fixture()
      const manager = SessionManager.create(root, join(root, "sessions"))
      const bind = () =>
        manager.appendCustomEntry(
          MEMORY_BINDING_CUSTOM_TYPE,
          createMemoryBinding({ identity: "agent-test", repoPath: paths.repo, boundAt: Date.now() }),
        )
      const say = (content: string) => {
        manager.appendMessage({ role: "user", content, timestamp: Date.now() })
        return manager.appendMessage(assistantMessage("OK"))
      }
      bind()
      const start = say("Sort the clay.")
      await startDisabled(manager)
      const off = say("Use cedar shelves.")
      if (enabled) bind()
      say("Label the kilns.")
      const connect = async () => {
        const pi = new MemoryFakeExtensionAPI()
        const append = pi.appendEntry.bind(pi)
        pi.appendEntry = (type, data, options) => {
          append(type, data, options)
          manager.appendCustomEntry(type, data)
        }
        // The engine stamps entries with the real clock. This run started before the edit below.
        const startedAt = () => (sameRun ? 0 : Date.now() - 1)
        if (enabled) {
          const boundAt = sameRun ? Date.now() : startedAt()
          const binding = createMemoryBinding({ identity: "agent-test", repoPath: paths.repo, boundAt })
          followMemorySwitch(pi, startedAt, () => ({ enabled, context: { binding } }))
        } else {
          createMemoryComponent({
            now: startedAt,
            loadConfig: () => loadedMemoryConfig(memorySettings({ enabled })),
            resolveCwd: () => manager.getCwd(),
          }).register(pi, componentContext())
          await pi.dispatch("session_start", {}, { sessionManager: manager })
        }
        return pi
      }
      let pi = await connect()
      // when
      const target = to === "off" ? off : start
      if (to === "root") manager.resetLeaf()
      else manager.branch(target)
      const copy = edit
        ? manager.appendMessage({ role: "user", content: "Glaze twice.", timestamp: Date.now() })
        : undefined
      const named = copy !== undefined && label ? manager.appendLabelChange(copy, "kept") : copy
      // As in the program: another handler of the event has already added an entry of its own.
      manager.appendCustomEntry("omo-memory:projection-pin", { invalidated: true })
      await pi.dispatch(
        "session_tree",
        { newLeafId: named ?? (to === "root" ? null : target) },
        { sessionManager: manager },
      )
      if (reset) manager.branch(target)
      if (restart) pi = await connect()
      await pi.dispatch("before_agent_start", {}, { sessionManager: manager })
      if (edit) manager.appendMessage(assistantMessage("OK"))
      else say("Glaze twice.")
      if (!enabled) bind()
      const wiring = createMemoryJournalWiring({ identityPaths: paths })
      await wiring.reconcileSession({ sessionManager: manager })
      const rows = await wiring.journalFor(manager.getSessionId()).readEntries()
      manager.dispose()
      // then
      const said = rows.flatMap((row) => (row.kind === "user" ? [row.text] : []))
      expect(said).toEqual([...(to === "root" ? [] : ["Sort the clay."]), ...(kept ? ["Glaze twice."] : [])])
      if (sameRun) expect(rows.map((row) => row.source_message_id)).not.toContain(off)
    },
  )

  test.each(["rules", "facts", "reflection", "dream"])("only enabled messages reach the %s payload", async (path) => {
    // given
    const { root, paths } = fixture()
    const manager = SessionManager.create(root, join(root, "sessions"))
    const bind = () =>
      manager.appendCustomEntry(
        MEMORY_BINDING_CUSTOM_TYPE,
        createMemoryBinding({ identity: "agent-test", repoPath: paths.repo, boundAt: Date.now() }),
      )
    const say = (content: string) => {
      manager.appendMessage({ role: "user", content, timestamp: Date.now() })
      manager.appendMessage(assistantMessage("OK"))
    }
    bind()
    say(pottery)
    await startDisabled(manager, path === "facts")
    say("Use cedar shelves.")
    bind()
    say("Label the kilns.")
    const file = manager.getSessionFile()
    manager.dispose()
    if (!file) throw Error("Missing session file")
    // when
    const sessionManager = SessionManager.open(file)
    const sessionId = sessionManager.getSessionId()
    const wiring = createMemoryJournalWiring({ identityPaths: paths })
    await wiring.reconcileSession({ sessionManager })
    sessionManager.dispose()
    const journal = wiring.journalFor(sessionId)
    let payload: string
    if (path === "rules" || path === "facts") {
      const queue = new FactsQueue({ identityPaths: paths })
      await queue.enqueue({
        identity: "agent-test",
        sessionId,
        conversationId: sessionId,
        entries: await journal.readEntries(),
      })
      const entries = await queue.listPending()
      payload =
        path === "facts"
          ? JSON.stringify(entries)
          : serializeFactsPayload({
              version: 1,
              identity: "agent-test",
              today: "2026-12-02",
              knownPeople: [],
              primaryHuman: { slug: "human", aliases: [] },
              agreements: [],
              entries,
            })
    } else {
      const store = new ReflectionReservationStore({
        identity: { id: "agent-test", safeSlug: "agent-test", paths },
        config: { stepCount: 1, onCompaction: true },
        getJournal: async () => journal,
      })
      const snapshot = await journal.captureReflectionSnapshot()
      if (!snapshot) throw Error("Missing snapshot")
      const result = await store.tryReserve({
        ...(path === "dream" ? { trigger: "dream" as const, origin: "idle" as const } : { trigger: "manual" as const }),
        conversationIds: [sessionId],
        snapshots: [{ conversationId: sessionId, snapshot }],
      })
      if (result.status !== "active") throw Error(result.status)
      payload = JSON.stringify(result.run.request)
    }
    // then
    expect(payload).toContain(pottery)
    expect(payload).toContain("Label the kilns.")
    expect(payload).not.toContain("Use cedar shelves.")
  })

  test.each(["enable", "repeat", "crash", "fork", "resume", "unbound", "on-off-on", "on-flag-off-on"])(
    "the journal keeps eligible messages in order (%s)",
    async (scenario) => {
      // given
      const { root, paths } = fixture()
      const writer = SessionManager.create(root, join(root, "sessions"))
      const bind = () =>
        writer.appendCustomEntry(
          MEMORY_BINDING_CUSTOM_TYPE,
          createMemoryBinding({ identity: "agent-test", repoPath: paths.repo, boundAt: Date.now() }),
        )
      const off = scenario === "enable" || scenario === "repeat"
      if (!off && scenario !== "unbound") bind()
      const first = writer.appendMessage({ role: "user", content: pottery, timestamp: Date.UTC(2026, 11, 1) })
      let answer = writer.appendMessage(assistantMessage("Which colors?"))
      const before = answer
      if (scenario === "on-off-on" || scenario === "on-flag-off-on") {
        const markers = await startDisabled(writer, true, scenario === "on-flag-off-on")
        expect(markers).toMatchObject([
          { customType: MEMORY_BINDING_CUSTOM_TYPE, data: { enabled: false }, options: { startupBookkeeping: true } },
        ])
        writer.appendMessage({ role: "user", content: "Use cedar shelves.", timestamp: Date.now() })
        answer = writer.appendMessage(assistantMessage("OK"))
        expect(await startDisabled(writer)).toEqual([])
      }
      if (scenario === "fork") await writer.createBranchedSession(answer)
      if (scenario !== "unbound" && scenario !== "crash") bind()
      const second = writer.appendMessage({
        role: "user",
        content: scenario === "repeat" ? pottery : "Continue.",
        timestamp: Date.UTC(2026, 11, 2),
      })
      const last = writer.appendMessage(assistantMessage("Done."))
      const file = writer.getSessionFile()
      writer.dispose()
      if (!file) throw Error("Missing session file")

      // when
      const sessionManager = SessionManager.open(file)
      try {
        if (scenario === "crash")
          sessionManager.appendCustomEntry(
            MEMORY_BINDING_CUSTOM_TYPE,
            createMemoryBinding({ identity: "agent-test", repoPath: paths.repo, boundAt: Date.now() }),
          )
        const wiring = createMemoryJournalWiring({ identityPaths: paths })
        await wiring.reconcileSession({ sessionManager })
        await wiring.reconcileSession({ sessionManager })
        const rows = await wiring.journalFor(sessionManager.getSessionId()).readEntries()
        // then
        expect(rows.map((row) => row.source_message_id)).toEqual(off ? [second, last] : [first, before, second, last])
        expect(rows.at(-2)).toMatchObject({ previous_message_id: answer, sent_at: "2026-12-02T00:00:00.000Z" })
        if (scenario === "repeat")
          expect(rows.filter((row) => row.kind === "user" && row.text === pottery)).toMatchObject([
            { source_message_id: second, sent_at: "2026-12-02T00:00:00.000Z" },
          ])
      } finally {
        sessionManager.dispose()
      }
    },
  )

  const ok = { ...userEntry("u", [{ type: "text", text: "ok" }]), parentId: "a" }
  const typed = { ...ok, inputSource: "interactive", inputAttribution: "user", inputUnchanged: true }
  const custom = (customType: string, display = false) => ({
    type: "custom_message",
    id: "u",
    parentId: "a",
    timestamp: "2026-08-09T00:00:00.000Z",
    customType,
    content: "ok",
    display,
  })
  const rpc = { inputSource: "rpc", inputAttribution: "agent" }
  const delivery = {
    ...custom("session_control_delivery", true),
    inputAttribution: "agent",
    details: { delivery_id: "d1", source: "session_control", deliverAs: "followUp" },
  }
  const sender = { id: "external-1" }

  async function queuedExchanges(paths: MemoryIdentityPaths, conversationId: string, rows: readonly TranscriptEntry[]) {
    const queue = new FactsQueue({ identityPaths: paths })
    await queue.enqueue({ identity: "agent-test", sessionId: conversationId, conversationId, entries: rows })
    return payloadExchanges({
      version: 1,
      identity: "agent-test",
      today: "2026-01-01",
      knownPeople: [],
      primaryHuman: { slug: "human", aliases: [] },
      entries: await queue.listPending(),
    })
  }

  test.each([
    ["outside delivery", { ...delivery, inputSender: sender }, false],
    ["thread delivery", delivery, false],
    [
      "bash execution",
      { type: "message", message: { role: "bashExecution", command: "echo test", output: "test" } },
      false,
    ],
    ["tool result", toolResultEntry("middle", "c1", "test"), false],
    ["image only", userEntry("middle", [{ type: "image", data: "", mimeType: "image/png" }]), false],
    ["held input", custom("held-input", true), false],
    ["resumed input", custom("session-resumed"), false],
    [
      "legacy delivery",
      { type: "message", message: { role: "custom", customType: "session_control_delivery" } },
      false,
    ],
    ["hidden recall", custom("omo-kibitzer:recall"), true],
    ["legacy hidden recall", { type: "message", message: { role: "custom", customType: "omo-kibitzer:recall" } }, true],
    ["custom bookkeeping", { type: "custom", customType: "state", data: {} }, true],
    ["model change", { type: "model_change", provider: "test", modelId: "model" }, true],
  ] as const)("%s between proposal and reply checks adjacency on both paths", async (_, middle, adjacent) => {
    // given
    const { paths } = fixture()
    const branch = [
      assistantEntry("a", { texts: ["Save?"] }),
      { ...middle, id: "middle", parentId: "a" },
      { ...typed, parentId: "middle" },
    ]

    // when
    const wiring = createMemoryJournalWiring({ identityPaths: paths })
    await wiring.reconcileSession(sessionCtx(branch))
    const live = pendingConsentExchange(branch, "call")
    const facts = await queuedExchanges(paths, "session-alpha", await wiring.journalFor("session-alpha").readEntries())

    // then
    const expected = adjacent ? [{ proposal: "Save?", reply: "ok" }] : []
    expect({ live, facts }).toEqual({ live: expected, facts: expected })
  })

  test.each([
    ["typed", typed, "person", "ok", true],
    [
      "changed by extension",
      { ...ok, inputSource: "interactive", inputAttribution: "user", inputText: "no" },
      "person",
      "no",
      false,
    ],
    ["plain RPC", { ...ok, ...rpc }, "agent", "ok", false],
    ["held parent input without metadata", custom("held-input", true), null, null, false],
    ["resumed parent input without metadata", custom("session-resumed"), null, null, false],
    ["held parent input", { ...custom("held-input", true), ...rpc, inputUnchanged: true }, null, null, false],
    ["resumed parent input", { ...custom("session-resumed"), ...rpc, inputText: "ok" }, null, null, false],
    ["extension send", { ...ok, inputSource: "extension", inputAttribution: "agent" }, "agent", "ok", false],
    ["thread delivery", delivery, null, null, false],
    [
      "outside delivery",
      {
        ...delivery,
        inputSender: sender,
        details: { ...delivery.details, sender: { ...sender, kind: "external", platform: "test" } },
      },
      null,
      null,
      false,
    ],
    [
      "schedule",
      { ...userEntry("u", "[Scheduled prompt 1] ok"), parentId: "a", ...rpc },
      "agent",
      "[Scheduled prompt 1] ok",
      false,
    ],
    ["monitor", custom("senpi-monitor:notification"), null, null, false],
    ["goal", custom("goal-continuation"), null, null, false],
    ["old session", ok, "unknown", "ok", false],
    ["import", typed, "unknown", "ok", false],
  ] as const)(
    "%s records only proven input and checks both consent paths",
    async (route, entry, origin, text, approved) => {
      // given
      const { root, paths } = fixture()
      const wiring = createMemoryJournalWiring({ identityPaths: paths })
      const branch = [assistantEntry("a", { texts: ["Save?"] }), entry]
      // Dream staging writes a separate journal and never adds the imported reply to the live branch.
      const live = route === "import" ? branch.slice(0, 1) : branch
      let conversationId = "session-alpha"

      // when
      if (route === "import") {
        const file = join(root, "import.jsonl")
        await writeFile(file, [{ type: "session", id: "s" }, ...branch].map((row) => JSON.stringify(row)).join("\n"))
        conversationId = (await stageDreamTranscript(file, paths.transcripts, paths.repo)).conversationId
      } else await wiring.reconcileSession(sessionCtx(live))
      const rows = await wiring.journalFor(conversationId).readEntries()
      const facts = await queuedExchanges(paths, conversationId, rows)

      // then
      expect(rows.filter((row) => row.kind === "user").map((row) => [row.origin, row.text])).toEqual(
        origin === null || text === null ? [] : [[origin, text]],
      )
      for (const exchanges of [pendingConsentExchange(live, "call"), facts]) {
        const receipt = resolveClaimReceipt({ source: "user", userQuote: "ok" }, exchanges)
        expect(receipt.source).toBe(approved ? "user" : "agent")
      }
    },
  )

  test("only an attributed original can replace generated text or identify a person", () => {
    // given
    const typed = { ...userEntry("u1", "generated"), inputAttribution: "user" }

    // when
    const rows = projectSessionEntries([
      typed,
      { ...typed, inputText: 1 },
      { ...typed, inputUnchanged: true },
      { ...typed, inputUnchanged: false },
      { ...typed, inputUnchanged: "true" },
      { ...typed, inputUnchanged: true, inputText: "ambiguous" },
      { ...typed, inputUnchanged: true, inputText: null },
      { ...typed, inputUnchanged: false, inputText: "ambiguous" },
      { ...typed, inputText: "original" },
      { ...typed, inputText: "" },
      { ...typed, inputAttribution: "agent", inputText: "ok" },
      { ...typed, inputAttribution: undefined, inputText: "ok" },
      { ...typed, inputText: "<hc>ok" },
      { ...userEntry("u2", "[Scheduled prompt 1] ok"), inputAttribution: "user", inputText: "ok" },
    ])

    // then
    expect(rows.map((row) => row.kind === "user" && [row.text, row.origin])).toEqual([
      ["generated", "unknown"],
      ["generated", "unknown"],
      ["generated", "person"],
      ["generated", "unknown"],
      ["generated", "unknown"],
      ["generated", "unknown"],
      ["generated", "unknown"],
      ["generated", "unknown"],
      ["original", "person"],
      ["", "person"],
      ["generated", "agent"],
      ["generated", "unknown"],
      ["<hc>ok", "agent"],
      ["ok", "agent"],
    ])
  })

  test("a malformed session sender lowers a person and keeps an agent", () => {
    // given
    const entry = { ...userEntry("u", "ok"), inputUnchanged: true, inputSender: { id: "external", label: false } }

    // when
    const rows = projectSessionEntries([
      { ...entry, inputAttribution: "user" },
      { ...entry, inputAttribution: "agent" },
    ])

    // then
    expect(rows.map((row) => row.kind === "user" && row.origin)).toEqual(["unknown", "agent"])
    for (const row of rows) expect(row).not.toHaveProperty("sender")
  })

  test("a reply after branch navigation takes its lead from the active branch", async () => {
    // given
    const { paths } = fixture()
    const wiring = createMemoryJournalWiring({ identityPaths: paths })
    const queue = new FactsQueue({ identityPaths: paths })
    const settle = async (branch: Record<string, unknown>[]) => {
      await wiring.reconcileSession(sessionCtx(branch))
      const entries = await wiring.journalFor("session-alpha").readEntries()
      return queue.enqueue({
        identity: "agent-test",
        sessionId: "session-alpha",
        conversationId: "session-alpha",
        entries,
      })
    }
    const active = assistantEntry("a1", { texts: ["Save A?"] })
    await settle([active, userEntry("u1", "no"), assistantEntry("a2", { texts: ["Save B?"] })])

    // when
    const result = await settle([active, { ...userEntry("u2", "ok"), inputAttribution: "user", inputUnchanged: true }])

    // then
    expect(result.enqueued && result.entry.lead).toMatchObject({ source_message_id: "a1", text: "Save A?" })
    expect(result.enqueued && result.entry.entries[0]).toMatchObject({ previous_message_id: "a1", origin: "person" })
  })

  test("600 reflected legacy relay rows leave the next genuine message visible to dream selection", async () => {
    // given
    const { paths } = fixture()
    const wiring = createMemoryJournalWiring({ identityPaths: paths })
    const journal = wiring.journalFor("session-alpha")
    await mkdir(journal.options.journalDir, { recursive: true })
    const legacy =
      Array.from({ length: 600 }, (_, i) =>
        JSON.stringify({
          kind: "user",
          text: "<hc>ok",
          captured_at: "2026-08-09T00:00:00Z",
          source_message_id: String(i),
          source_line_id: i + ":user",
        }),
      ).join("\n") + "\n"
    await writeFile(journal.transcriptPath, legacy)
    const snapshot = await journal.captureReflectionSnapshot()
    if (!snapshot) throw new Error("missing relay snapshot")
    expect(snapshot.entries).toHaveLength(600)
    expect(snapshot.entries[0]).toMatchObject({ origin: "agent" })
    await journal.finalizeReflection(snapshot, true)

    // when
    await wiring.reconcileSession(sessionCtx([typed]))
    journal.releaseCache()
    const options = {
      transcriptsDir: paths.transcripts,
      autoSelectMax: 1,
      autoSelectMaxBytes: 10000,
      now: () => new Date(),
    }
    const fast = await computeUnreflectedVolumeFast(options)
    const full = (await journal.getState()).unreflected_bytes
    const selected = await selectDreamConversations(options)

    // then
    expect(full).toBe(fast)
    expect(fast).toBeGreaterThan(0)
    expect(await computeUnreflectedVolume(options)).toBe(2)
    expect(selected.conversationIds).toEqual(["session-alpha"])
  })

  test("branch attribution survives journal snapshots, queue recovery and the extraction payload", async () => {
    // given
    const { paths } = fixture()
    const wiring = createMemoryJournalWiring({
      identityPaths: paths,
      createJournal: (journalDir) => new TranscriptJournal({ journalDir, now: () => new Date("2026-12-01T12:00:00Z") }),
    })
    const sender = { id: "external-1", label: "Reviewer" }
    const branch = [
      {
        ...userEntry("u1", "generated", Date.parse("2026-08-08T23:59:00Z")),
        inputAttribution: "user",
        inputText: "typed",
        inputSender: sender,
      },
      { ...userEntry("u2", "rpc", 1e20), inputAttribution: "agent", inputSender: { id: "external-2" } },
      { ...userEntry("u3", "legacy", null), timestamp: undefined },
      {
        ...userEntry("u4", "<hc from=worker>ok", NaN),
        inputAttribution: "user",
        inputText: "ok",
        timestamp: "2026-02-30T00:00:00Z",
      },
      { ...userEntry("u5", [{ type: "text", text: "<hc>ok" }]), inputAttribution: "user" },
      userEntry("u6", "[Scheduled prompt 1] ok"),
      { ...userEntry("u7", "unrecognized"), inputAttribution: "person", inputSender: { id: "" } },
      { ...assistantEntry("a1", { texts: ["done"] }), inputAttribution: "user", inputSender: sender },
    ]

    // when
    await wiring.reconcileSession(sessionCtx(branch))
    const journal = wiring.journalFor("session-alpha")
    journal.releaseCache()
    const queue = new FactsQueue({ identityPaths: paths })
    await queue.enqueue({
      identity: "agent-test",
      sessionId: "session-alpha",
      conversationId: "session-alpha",
      entries: await journal.readEntries(),
    })
    const pending = await queue.listPending()
    const payload: FactsPayload = JSON.parse(
      serializeFactsPayload({
        version: 1,
        identity: "agent-test",
        today: "2026-01-01",
        knownPeople: [],
        primaryHuman: { slug: "human", aliases: [] },
        entries: pending,
      }),
    )

    // then
    const reflection = await journal.captureReflectionSnapshot()
    for (const rows of [
      reflection?.entries,
      await journal.readEntriesSnapshot(),
      pending[0]?.entries,
      payload.entries[0]?.entries,
    ]) {
      expect(rows?.map((row) => (row.kind === "user" ? row.origin : row.kind))).toEqual([
        "person",
        "agent",
        "unknown",
        "agent",
        "agent",
        "agent",
        "unknown",
        "assistant",
      ])
      expect(rows?.[0]).toMatchObject({
        sender: { id: "external-1", label: "Reviewer" },
        sent_at: "2026-08-08T23:59:00.000Z",
        text: "typed",
        captured_at: "2026-12-01T12:00:00.000Z",
      })
      for (const index of [2, 3, 7]) expect(rows?.[index]).not.toHaveProperty("sent_at")
      expect(rows?.[1]).toMatchObject({ sender: { id: "external-2" }, sent_at: "2026-08-09T00:00:00.000Z" })
      expect(rows?.[6]).not.toHaveProperty("sender")
      expect(rows?.[7]).not.toHaveProperty("origin")
      expect(rows?.[7]).not.toHaveProperty("sender")
    }
  })

  test("#given a 3-turn session with a tool call #when agent_settled fires #then rows are projected and steps equal 3", async () => {
    const { paths } = fixture()
    const pi = new FakeExtensionAPI()
    const wiring = createMemoryJournalWiring({ identityPaths: paths })
    wiring.register(pi)
    const entries = [
      userEntry("u1", "first question"),
      assistantEntry("a1", { texts: ["answer one"] }),
      compactionEntry("c0"),
      userEntry("u2", "second question"),
      assistantEntry("a2", {
        texts: ["answer two"],
        toolCalls: [{ id: "c1", name: "read", args: { path: "/tmp/x" } }],
      }),
      toolResultEntry("tr1", "c1", "file body"),
      userEntry("u3", "third question"),
      assistantEntry("a3", { texts: ["answer three"] }),
    ]

    const results = await pi.dispatch("agent_settled", {}, sessionCtx(entries))

    expect(results).toEqual([{ appended: 7, skipped: 0 }])
    const journal = wiring.journalFor("session-alpha")
    const rows = await journal.readEntries()
    expect(rows[0]).toMatchObject({ sent_at: "1970-01-01T00:00:00.001Z" })
    expect(rows.map((row) => row.kind)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
      "tool_call",
      "user",
      "assistant",
    ])
    expect(rows.map((row) => row.source_line_id)).toEqual([
      "u1:user",
      "a1:assistant",
      "u2:user",
      "a2:assistant",
      "a2:tool:c1",
      "u3:user",
      "a3:assistant",
    ])
    expect(rows[4]).toMatchObject({
      kind: "tool_call",
      name: "read",
      argsText: '{"path":"/tmp/x"}',
      resultText: "file body",
      resultOk: true,
    })
    const state = await journal.getState()
    expect(state.total_completed_steps).toBe(3)
    expect(state.steps_since_last_successful_reflection).toBe(3)
    expect(existsSync(join(paths.transcripts, "session-alpha", "transcript.jsonl"))).toBe(true)
  })

  test("#given turn 1 journaled before a crash #when session_start reconciles the full branch #then only missing rows are appended", async () => {
    const { paths } = fixture()
    const turn1 = [userEntry("u1", "first question"), assistantEntry("a1", { texts: ["answer one"] })]
    const turn2 = [userEntry("u2", "second question"), assistantEntry("a2", { texts: ["answer two"] })]
    const beforeCrash = createMemoryJournalWiring({ identityPaths: paths })
    const pi1 = new FakeExtensionAPI()
    beforeCrash.register(pi1)
    await pi1.dispatch("agent_settled", {}, sessionCtx(turn1))

    const afterRestart = createMemoryJournalWiring({ identityPaths: paths })
    const pi2 = new FakeExtensionAPI()
    afterRestart.register(pi2)
    const recovered = await pi2.dispatch("session_start", {}, sessionCtx([...turn1, ...turn2]))

    expect(recovered).toEqual([{ appended: 2, skipped: 2 }])
    const rows = await afterRestart.journalFor("session-alpha").readEntries()
    expect(rows).toHaveLength(4)
    expect(new Set(rows.map((row) => row.source_line_id)).size).toBe(4)
    const settledAgain = await pi2.dispatch("agent_settled", {}, sessionCtx([...turn1, ...turn2]))
    expect(settledAgain).toEqual([{ appended: 0, skipped: 4 }])
    const state = await afterRestart.journalFor("session-alpha").getState()
    expect(state.total_completed_steps).toBe(2)
  })

  test("#given role-custom entries in the branch #when settled #then only user and assistant rows journal, whatever the custom type", async () => {
    // given: a kibitzer recall hint and a foreign extension's custom message, both in the
    // role-custom `message` shape older writers can leave behind
    const { paths } = fixture()
    const pi = new FakeExtensionAPI()
    const wiring = createMemoryJournalWiring({ identityPaths: paths })
    wiring.register(pi)
    const customEntry = (id: string, customType: string): Record<string, unknown> => ({
      type: "message",
      id,
      parentId: null,
      timestamp: "2026-08-09T00:00:01.500Z",
      message: {
        role: "custom",
        customType,
        content: [{ type: "text", text: "drain kubernetes nodes" }],
        display: false,
      },
    })
    const entries = [
      userEntry("u1", "deploy question"),
      customEntry("x1", "omo-kibitzer:recall"),
      customEntry("x2", "vendor-banner:notice"),
      assistantEntry("a1", { texts: ["answer one"] }),
    ]

    // when
    const results = await pi.dispatch("agent_settled", {}, sessionCtx(entries))

    // then: the foreign custom entry is admitted by the filter and still journals nothing,
    // because projections only ever emit user and assistant rows (pre-feature behavior)
    expect(results).toEqual([{ appended: 2, skipped: 0 }])
    const rows = await wiring.journalFor("session-alpha").readEntries()
    expect(rows.map((row) => row.source_line_id)).toEqual(["u1:user", "a1:assistant"])
  })

  test("#given a tool-only assistant message #when settled #then no assistant row and no step increment", async () => {
    const { paths } = fixture()
    const pi = new FakeExtensionAPI()
    const wiring = createMemoryJournalWiring({ identityPaths: paths })
    wiring.register(pi)
    const entries = [
      userEntry("u1", "run ls"),
      assistantEntry("a1", { toolCalls: [{ id: "c1", name: "bash", args: { command: "ls" } }] }),
      toolResultEntry("tr1", "c1", "total 0"),
    ]

    const results = await pi.dispatch("agent_settled", {}, sessionCtx(entries))

    expect(results).toEqual([{ appended: 2, skipped: 0 }])
    const rows = await wiring.journalFor("session-alpha").readEntries()
    expect(rows.map((row) => row.kind)).toEqual(["user", "tool_call"])
    expect(rows[1]).toMatchObject({
      source_line_id: "a1:tool:c1",
      resultText: "total 0",
      resultOk: true,
    })
    const state = await wiring.journalFor("session-alpha").getState()
    expect(state.total_completed_steps).toBe(0)
  })

  test("#given redacted and visible thinking blocks #when settled #then reasoning rows use the placeholder and source index", async () => {
    const { paths } = fixture()
    const pi = new FakeExtensionAPI()
    const wiring = createMemoryJournalWiring({ identityPaths: paths })
    wiring.register(pi)
    const entries = [
      userEntry("u1", "think"),
      assistantEntry("a1", { texts: ["done"], thinkings: [{ redacted: true }, "visible thought"] }),
    ]

    await pi.dispatch("agent_settled", {}, sessionCtx(entries))

    const rows = await wiring.journalFor("session-alpha").readEntries()
    expect(rows.map((row) => row.kind)).toEqual(["user", "assistant", "reasoning", "reasoning"])
    expect(rows[2]).toMatchObject({ text: REDACTED_REASONING_TEXT, source_line_id: "a1:reasoning:0" })
    expect(rows[3]).toMatchObject({ text: "visible thought", source_line_id: "a1:reasoning:1" })
  })

  test("#given an aborted run with an error message #when settled #then rows still journal including an error row", async () => {
    const { paths } = fixture()
    const pi = new FakeExtensionAPI()
    const wiring = createMemoryJournalWiring({ identityPaths: paths })
    wiring.register(pi)
    const entries = [
      userEntry("u1", "go"),
      assistantEntry("a1", { texts: ["partial answer"], errorMessage: "request aborted" }),
    ]

    const results = await pi.dispatch("agent_settled", {}, sessionCtx(entries))

    expect(results).toEqual([{ appended: 3, skipped: 0 }])
    const rows = await wiring.journalFor("session-alpha").readEntries()
    expect(rows.map((row) => row.kind)).toEqual(["user", "assistant", "error"])
    expect(rows[2]).toMatchObject({ text: "request aborted", source_line_id: "a1:error" })
    const state = await wiring.journalFor("session-alpha").getState()
    expect(state.total_completed_steps).toBe(1)
  })

  test("#given message_end and turn_end #when dispatched #then nothing is written and only settle/start handlers exist", async () => {
    const { paths } = fixture()
    const pi = new FakeExtensionAPI()
    const wiring = createMemoryJournalWiring({ identityPaths: paths })
    wiring.register(pi)
    const entries = [userEntry("u1", "hi"), assistantEntry("a1", { texts: ["hello"] })]

    expect(pi.handlers.map((handler) => handler.event)).toEqual(["session_start", "agent_settled"])
    expect(await pi.dispatch("message_end", {}, sessionCtx(entries))).toEqual([])
    expect(await pi.dispatch("turn_end", {}, sessionCtx(entries))).toEqual([])
    expect(await wiring.journalFor("session-alpha").readEntries()).toEqual([])
  })

  test("#given block-structured user content and split assistant texts #when settled #then texts concatenate canonically", async () => {
    const { paths } = fixture()
    const pi = new FakeExtensionAPI()
    const wiring = createMemoryJournalWiring({ identityPaths: paths })
    wiring.register(pi)
    const entries = [
      userEntry("u1", [
        { type: "text", text: "hi" },
        { type: "image", data: "Zm9v", mimeType: "image/png" },
        { type: "text", text: "there" },
      ]),
      assistantEntry("a1", { texts: ["Hello", "", "world"] }),
    ]

    await pi.dispatch("agent_settled", {}, sessionCtx(entries))

    const rows = await wiring.journalFor("session-alpha").readEntries()
    expect(rows.map((row) => row.kind)).toEqual(["user", "assistant"])
    expect(rows[0]).toMatchObject({ text: "hi\nthere" })
    expect(rows[1]).toMatchObject({ text: "Hello\nworld" })
  })

  test("#given a fresh session #when session_start fires #then the branch reconciles like a settle", async () => {
    const { paths } = fixture()
    const pi = new FakeExtensionAPI()
    const wiring = createMemoryJournalWiring({ identityPaths: paths })
    wiring.register(pi)
    const entries = [userEntry("u1", "hi"), assistantEntry("a1", { texts: ["hello"] })]

    const results = await pi.dispatch("session_start", {}, sessionCtx(entries))

    expect(results).toEqual([{ appended: 2, skipped: 0 }])
    const state = await wiring.journalFor("session-alpha").getState()
    expect(state.total_completed_steps).toBe(1)
  })

  test("#given an errored tool result #when settled #then the tool_call row joins resultOk false", async () => {
    const { paths } = fixture()
    const pi = new FakeExtensionAPI()
    const wiring = createMemoryJournalWiring({ identityPaths: paths })
    wiring.register(pi)
    const entries = [
      userEntry("u1", "read it"),
      assistantEntry("a1", { toolCalls: [{ id: "c1", name: "read", args: { path: "/missing" } }] }),
      toolResultEntry("tr1", "c1", "ENOENT: no such file", true),
    ]

    await pi.dispatch("agent_settled", {}, sessionCtx(entries))

    const rows = await wiring.journalFor("session-alpha").readEntries()
    expect(rows[1]).toMatchObject({
      kind: "tool_call",
      resultText: "ENOENT: no such file",
      resultOk: false,
    })
  })

  test("#given a malformed event context #when handlers fire #then the reconcile is a no-op", async () => {
    const { paths } = fixture()
    const pi = new FakeExtensionAPI()
    const wiring = createMemoryJournalWiring({ identityPaths: paths })
    wiring.register(pi)

    expect(await pi.dispatch("agent_settled", {}, undefined)).toEqual([{ appended: 0, skipped: 0 }])
    expect(await pi.dispatch("agent_settled", {}, { sessionManager: {} })).toEqual([{ appended: 0, skipped: 0 }])
  })

  test("#given the journal lock times out under contention #when agent_settled fires #then the handler degrades to a no-op and warns instead of rejecting", async () => {
    // given: a journal whose lock gives up the way the real one does after its 5 s wait on a live foreign
    // owner; that wait and its typed JournalLockTimeoutError are owned by memory-core's journal/lock.test.ts
    // ("#given a live foreign owner that keeps the lock #when the acquisition wait expires ...").
    const { paths } = fixture()
    const lockedPaths: string[] = []
    const warnings: Array<{ message: string; details?: unknown }> = []
    const pi = new FakeExtensionAPI()
    const wiring = createMemoryJournalWiring({
      identityPaths: paths,
      createJournal: (journalDir) =>
        new TranscriptJournal({
          journalDir,
          lock: async (lockPath) => {
            lockedPaths.push(lockPath)
            throw new JournalLockTimeoutError(lockPath)
          },
        }),
      logger: { info: () => {}, warn: (message, details) => warnings.push({ message, details }), error: () => {} },
    })
    wiring.register(pi)
    const entries = [userEntry("u1", "question"), assistantEntry("a1", { texts: ["answer"] })]

    // when: the settled handler runs against the contended journal
    const result = await pi.dispatch("agent_settled", {}, sessionCtx(entries, "session-contended"))

    // then: the handler resolved to a no-op append (no lock error escaped), and the lock contention was warned
    expect(lockedPaths).toEqual([join(paths.transcripts, "session-contended", "state.lock")])
    expect(result).toEqual([{ appended: 0, skipped: 0 }])
    expect(warnings.length).toBe(1)
    expect(warnings[0]?.message).toMatch(/lock contention|journal/)
  })

  test("#given a session that never carried a message #when session_start and agent_settled fire #then no journal is created (#9737)", async () => {
    const { paths } = fixture()
    const pi = new FakeExtensionAPI()
    createMemoryJournalWiring({ identityPaths: paths }).register(pi)

    const started = await pi.dispatch("session_start", {}, sessionCtx([], "control-session"))
    const settled = await pi.dispatch("agent_settled", {}, sessionCtx([], "control-session"))

    expect(started).toEqual([{ appended: 0, skipped: 0 }])
    expect(settled).toEqual([{ appended: 0, skipped: 0 }])
    expect(existsSync(join(paths.transcripts, "control-session"))).toBe(false)
  })
})
