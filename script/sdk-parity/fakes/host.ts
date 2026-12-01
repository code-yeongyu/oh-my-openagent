import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { callSignal } from "../../../packages/omo-senpi/src/components/call-budget/call-deadline"
import { scriptedAttach } from "../../../packages/omo-senpi/src/components/remote/testing/scripted-attach"
import type { JsonObject } from "../../../packages/omo-senpi/src/components/remote/types"
import type { ThreadHost, ThreadHostSession } from "../../../packages/omo-senpi/src/components/thread/tools/ports"
import type { Recorder } from "./recorder"

// The engine host port (ThreadHost) over one recorder, shaped as the live surface is: `listView` lists every endpoint
// (host.list_sessions, with the view request the core passed), the per-session methods act on the session the core
// addressed (host.rename_session {thread, name}, host.release_session {thread, reason, ...}, host.abort {thread} for the
// engine's interrupt, host.unload_session {thread, ...the unload's options}, host.set_thinking_level {thread, level};
// host.get_state answers the turn a scenario states, `result: {turn: "running"}`). A `result: "pending"` is no answer: the
// fake moves the scenario's virtual clock past any deadline and holds until the call's signal ends it. Each thread it holds has a
// session file under the agent dir, so a thread the scenario gives as ended is resumable from disk and not live. The
// host spans two workspaces: t-1 runs in the caller's cwd and t-3 in another folder; a scenario moves a thread to that
// other workspace with `given: {thread, workspace: "elsewhere"}`, so a call finds it only with all_scope.
// get_messages answers a scenario's stated `result: {items: n}` with that many messages (none by default). An engine
// that pages its entries is one the scenario gives `{pages: true}`: its sessions then hold PAGED_MESSAGES messages
// (entries m0..m5) that get_entries answers, so a read names each by its durable id (#14951); without it the host has no
// get_entries, as an engine before it.

const HOST_SOCKET = "/tmp/i-0123456789abcdef.sock"
const HOST_THREADS = ["t-1", "t-3"] as const
const ELSEWHERE_THREADS: readonly string[] = ["t-3"]

const PAGED_MESSAGES = 6

/** A linear session of `count` message entries, m0 the root, alternating user and assistant. */
const pagedEntries = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    type: "message",
    id: `m${index}`,
    parentId: index === 0 ? null : `m${index - 1}`,
    timestamp: new Date(Date.UTC(2026, 10, 1) + index * 1000).toISOString(),
    message: { role: index % 2 === 0 ? "user" : "assistant", content: `message ${index}`, timestamp: index },
  }))

/** `n` messages, as a stated `{items: n}` asks get_messages to answer. */
const messagesOf = (result: unknown) => {
  const count = Reflect.get(Object(result), "items")
  return Array.from({ length: typeof count === "number" ? count : 0 }, (_, index) => ({
    role: index % 2 === 0 ? "user" : "assistant",
    content: `message ${index}`,
    timestamp: index,
  }))
}

// #14939: the catalog every thread on this host reads (a read the table has no operation for, so it is not recorded), and
// the levels its models take. A model in the table is a `provider/id` string; the engine answers `{ provider, id }`.
export const CATALOG = [
  { provider: "openai", id: "m-0" },
  { provider: "anthropic", id: "m-1" },
  { provider: "google", id: "m-2" },
] as const
export const LEVELS = ["off", "low", "high"] as const
const engineModel = (model: unknown): unknown => {
  if (typeof model !== "string") return model
  const slash = model.indexOf("/")
  return { provider: model.slice(0, slash), id: model.slice(slash + 1) }
}
/** A `get_state` answer from the table's shape: models as `provider/id`, a held switch as `pendingModelSwitch`. */
export const engineState = (state: Readonly<Record<string, unknown>>): Record<string, unknown> => ({
  ...state,
  ...(state["model"] === undefined ? {} : { model: engineModel(state["model"]) }),
  ...(state["pendingModelSwitch"] === undefined
    ? {}
    : { pendingModelSwitch: engineModel(state["pendingModelSwitch"]) }),
})

const unused = (method: string) => async (): Promise<never> => {
  throw new Error(`fake host: ${method} is not faked; a scenario that reaches it needs this fake extended`)
}

const PENDING_ADVANCE_MS = 60_000

export function hostPort(
  recorder: Recorder,
  where: { readonly agentDir: string; readonly cwd: string; readonly elsewhere: string },
  clock: { readonly advance: (ms: number) => void },
): ThreadHost {
  // A stated "pending" answer: armed on the call's own signal first, then the clock moves, so a deadline that fires on the
  // move ends the hold at once.
  const answered = async <T>(result: unknown, answer: () => T): Promise<T> => {
    if (result !== "pending") return answer()
    const signal = callSignal()
    const held = new Promise<never>((_, reject) => {
      if (signal?.aborted === true) reject(new Error("the call's signal ended a pending answer"))
      signal?.addEventListener("abort", () => reject(new Error("the call's signal ended a pending answer")), {
        once: true,
      })
    })
    clock.advance(PENDING_ADVANCE_MS)
    return await held
  }
  const given = recorder.given("host")
  const ended = given["session"] === "ended" ? [given["thread"]] : []
  const moved = given["workspace"] === "elsewhere" ? [given["thread"]] : []
  const pages = given["pages"] === true
  const cwdOf = (thread: string): string =>
    ELSEWHERE_THREADS.includes(thread) || moved.includes(thread) ? where.elsewhere : where.cwd
  const session = (thread: string, name: string): ThreadHostSession => ({
    sessionId: `rpc-${thread}`,
    durableSessionId: thread,
    cwd: cwdOf(thread),
    name,
    status: "open",
    socket: HOST_SOCKET,
    endpoint_kind: "rpc_host",
  })
  const sessionsDir = join(where.agentDir, "sessions", "--fake--")
  const writeSessionFiles = (): void => {
    mkdirSync(sessionsDir, { recursive: true })
    mkdirSync(where.elsewhere, { recursive: true })
    for (const thread of HOST_THREADS)
      writeFileSync(
        join(sessionsDir, `2026-11-01T00-00-00-000Z_${thread}.jsonl`),
        `${JSON.stringify({ type: "session", id: thread, cwd: cwdOf(thread), timestamp: "2026-11-01T00:00:00Z" })}\n`,
      )
  }
  const durableOf = (routing: string, durable?: string): string => durable ?? routing.replace(/^rpc-/, "")
  // #14931: the engine's attach of one session (host.subscribe {thread}). The session runs one turn as it is attached,
  // what a follow that sends nothing sees, and one more stamped with each delivery the gateway woke it with, before or
  // after the attach, so a follow from a send ends on that send's own turn.
  const attached = new Map<string, ReturnType<typeof scriptedAttach>[]>()
  const woken = new Map<string, string[]>()
  const turn = (delta: string, clientMessageId?: string): JsonObject[] => {
    const stamp: JsonObject = clientMessageId === undefined ? {} : { clientMessageId }
    return [
      { type: "agent_start", runId: `run-${delta}` },
      { type: "turn_start", ...stamp },
      { type: "message_update", ...stamp, message: {}, assistantMessageEvent: { type: "text_delta", delta } },
      { type: "agent_end", messages: [], willRetry: false, ...stamp },
      { type: "agent_settled" },
    ]
  }
  let current: { provider: string; id: string } = { ...CATALOG[0] }
  const effects = new Set<string>()
  const listView: NonNullable<ThreadHost["listView"]> = async (request = {}) => {
    const { result } = recorder.record("host", "list_sessions", { ...request })
    await answered(result, () => undefined)
    writeSessionFiles()
    if (Reflect.get(Object(result), "error") !== undefined) {
      const error = new Error(`host_unavailable:${HOST_SOCKET}`)
      if (request.offline !== true) throw error
      return { sessions: [], hosts: [{ socket: HOST_SOCKET, error }], disk: [] }
    }
    const names = (Reflect.get(Object(result), "names") as readonly string[] | undefined) ?? []
    const sessions = [
      ...HOST_THREADS.filter((thread) => !ended.includes(thread)).map((thread) => session(thread, `lane ${thread}`)),
      ...names.map((name, index) => session(`other-${index}`, name)),
    ]
    const host = {
      socket: HOST_SOCKET,
      list_sessions: { sessions },
      endpoint_kind: "rpc_host" as const,
      alive: true as const,
    }
    return { sessions, hosts: [host], disk: [] }
  }
  const port: ThreadHost = {
    socket: HOST_SOCKET,
    listSessions: async () => (await listView()).sessions,
    listView,
    openSession: unused("openSession"),
    getMessages: async (sessionId) => {
      const { result } = recorder.record("host", "get_messages", { thread: durableOf(sessionId) })
      return messagesOf(result)
    },
    ...(pages
      ? {
          getEntries: async (sessionId: string, page: Readonly<Record<string, unknown>>) => {
            recorder.record("host", "get_entries", { thread: durableOf(sessionId) })
            const entries = pagedEntries(PAGED_MESSAGES)
            // `since` asks for the entries after one, `before` for those before it; a page holds the rest at once.
            const at = (id: unknown) => entries.findIndex((entry) => entry.id === id)
            const range =
              page["since"] !== undefined
                ? entries.slice(at(page["since"]) + 1)
                : page["before"] !== undefined
                  ? entries.slice(0, Math.max(0, at(page["before"])))
                  : entries
            return { entries: range, leafId: entries.at(-1)?.id ?? null, hasMore: false }
          },
        }
      : {}),
    getState: async (sessionId, durable) => {
      const { result } = recorder.record("host", "get_state", { thread: durableOf(sessionId, durable) })
      // A stated failure is a read that got no answer (a lost reply): the socket client throws it the same way.
      const failed = Reflect.get(Object(result), "code")
      if (typeof failed === "string") throw new Error(`${failed}: the reply to get_state was lost`)
      // `turn: "running"` states a turn in flight; the rest of a stated answer is the engine's state.
      const { turn, ...state } = (result ?? given["state"] ?? {}) as Readonly<Record<string, unknown>>
      const isStreaming = turn === "running"
      // With no state stated, an engine that applies every switch at once: the model last set is in effect.
      if (Object.keys(state).length === 0)
        return { isStreaming, model: current, thinkingLevel: "off", pendingModelSwitch: null }
      return { isStreaming, ...engineState(state) }
    },
    attachSession: async (target) => {
      recorder.record("host", "subscribe", { thread: target.durableId })
      const engine = scriptedAttach({ device: target.device, session: target.sessionId })
      attached.set(target.durableId, [...(attached.get(target.durableId) ?? []), engine])
      engine.push(turn("attached"))
      for (const delivery of woken.get(target.durableId) ?? []) engine.push(turn(delivery, delivery))
      return engine.attach
    },
    capabilities: async () => {
      const { result } = recorder.record("host", "get_protocol_info", {})
      return (Reflect.get(Object(result), "capabilities") as readonly string[] | undefined) ?? []
    },
    prompt: unused("prompt"),
    interrupt: async (sessionId, request, durable) => {
      const { result } = recorder.record("host", "abort", {
        thread: durableOf(sessionId, durable),
        ...(request.turnId === undefined ? {} : { turn_id: request.turnId }),
      })
      return await answered(result, () => ({ interrupted: true }))
    },
    unloadSession: async (sessionId, durable, options = {}) => {
      const { result } = recorder.record("host", "unload_session", {
        thread: durableOf(sessionId, durable),
        ...options,
      })
      return await answered(result, () => ({
        outcome: "unloaded" as const,
        dropped_deliveries: [],
        dropped_user_messages: [],
      }))
    },
    // The guarded resume is one engine exchange on the holder's own attachment (control/resume.ts); the trace names it
    // by the record it ends with.
    resumeGuarded: async (sessionId, durable) => {
      recorder.record("host", "resume_session", { thread: durableOf(sessionId, durable) })
      return { kind: "ok", thread: durable, resumed: true, turn_started: true }
    },
    setSessionName: async (sessionId, name, durable) => {
      const { result } = recorder.record("host", "rename_session", { thread: durableOf(sessionId, durable), name })
      await answered(result, () => undefined)
    },
    // The session's catalog is the host given's `models` (provider/id) when the scenario states them, else CATALOG.
    setModel: async (sessionId, provider, modelId, durable, effectId) => {
      // The engine's effect ledger (senpi runSetModel): a repeated effect id is answered as a replay of the first switch
      // and switches nothing; another id is another switch.
      const replay = effectId !== undefined && effects.has(effectId)
      const { result } = recorder.record("host", "set_model", {
        thread: durableOf(sessionId, durable),
        model: `${provider}/${modelId}`,
        ...(effectId === undefined ? {} : { effect: effectId }),
        ...(replay ? { replay: true } : {}),
      })
      if (replay) return { provider, id: modelId }
      await answered(result, () => undefined)
      if (effectId !== undefined) effects.add(effectId)
      current = { provider, id: modelId }
      return { provider, id: modelId }
    },
    getAvailableModels: async () => {
      const models = given["models"] as readonly string[] | undefined
      if (models === undefined) return CATALOG.map((model) => ({ ...model }))
      return models.map((model) => engineModel(model) as { provider: string; id: string })
    },
    setThinkingLevel: async (sessionId, level, _scope, durable) => {
      const { result } = recorder.record("host", "set_thinking_level", { thread: durableOf(sessionId, durable), level })
      const code = Reflect.get(Object(result), "code")
      // The live surface's rethrow of the engine's refusal (live-surface.ts), so the control types it.
      if (code === "thinking_level_unsupported" || code === "invalid_level")
        throw new Error(`thinking_level_unsupported:Thinking level ${level} is not supported by the active model.`)
      await answered(result, () => undefined)
    },
    getAvailableThinkingLevels: async () => [...LEVELS],
    gateway: {
      // The wake that hands a written delivery to its live session, named host.prompt {thread} in the table (the gateway
      // never prompts a session itself); the session's drain admits what it was handed.
      wake: async (endpoint, deliveryIds) => {
        recorder.record("host", "prompt", { thread: endpoint.durable_session_id })
        const thread = endpoint.durable_session_id
        woken.set(thread, [...(woken.get(thread) ?? []), ...deliveryIds])
        for (const engine of attached.get(thread) ?? [])
          for (const delivery of deliveryIds) engine.push(turn(delivery, delivery))
        return { admitted: deliveryIds.map((delivery_id) => ({ delivery_id, kind: "queued" as const })) }
      },
      releaseSession: async (endpoint, request) => {
        const { result } = recorder.record("host", "release_session", {
          thread: endpoint.durable_session_id,
          ...request,
        })
        if (result !== undefined) return result as never
        return {
          success: true,
          data: {
            released: true,
            session_path: join(sessionsDir, `${endpoint.durable_session_id}.jsonl`),
            attachments: 0,
            dropped: { deliveries: [], user_messages: [] },
          },
        }
      },
    },
  }
  return { ...port, endpoint: () => port }
}
