import { engineState, MODELS, LEVELS, modelOf } from "./thread-models"
import { messagesOf, PAGED_MESSAGES, pagedEntries } from "./thread-host-messages"
import { mkdirSync, writeFileSync, utimesSync } from "node:fs"
import { join } from "node:path"

import type { ThreadHost, ThreadHostSession } from "../../../packages/omo-senpi/src/components/thread/tools/ports"
import type { Recorder } from "./recorder"

// The engine host port (ThreadHost) over one recorder, shaped as the live surface is: `listView` lists every endpoint
// (host.list_sessions, with the view request the core passed), the per-session methods act on the session the core
// addressed (host.rename_session {thread, name}, host.release_session {thread, reason, ...}). Each thread it holds has a
// session file under the agent dir, so a thread the scenario gives as ended is resumable from disk and not live. The
// host spans two workspaces: t-1 runs in the caller's cwd and t-3 in another folder; a scenario moves a thread to that
// other workspace with `given: {thread, workspace: "elsewhere"}`, so a call finds it only with all_scope.

const HOST_SOCKET = "/tmp/i-0123456789abcdef.sock"
const HOST_THREADS = ["t-1", "t-3"] as const
const ELSEWHERE_THREADS: readonly string[] = ["t-3"]

const unused = (method: string) => async (): Promise<never> => {
  throw new Error(`fake host: ${method} is not faked; a scenario that reaches it needs this fake extended`)
}

export function hostPort(
  recorder: Recorder,
  where: {
    readonly agentDir: string
    readonly cwd: string
    readonly elsewhere: string
    readonly store?: import("../../../packages/omo-senpi/src/components/thread/gateway/store").GatewayStore
    readonly advance?: (ms: number) => void
  },
): ThreadHost {
  const given = recorder.given("host")
  let current = modelOf(typeof given["model"] === "string" ? given["model"] : "openai/m-0"),
    thinkingLevel = String(given["thinkingLevel"] ?? "low")
  const effects = new Set<string>()
  // The threads an abort reached: an interrupted turn has ended, so the engine no longer reports it running (#15901).
  const aborted = new Set<string>()
  const ended = given["session"] === "ended" ? [given["thread"]] : []
  const moved = given["workspace"] === "elsewhere" ? [given["thread"]] : []
  const cwdOf = (thread: string): string =>
    ELSEWHERE_THREADS.includes(thread) || moved.includes(thread) ? where.elsewhere : where.cwd
  const session = (thread: string, name: string): ThreadHostSession => ({
    sessionId: `rpc-${thread}`,
    durableSessionId: thread,
    cwd: cwdOf(thread),
    name,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    status: "open",
    socket: HOST_SOCKET,
    endpoint_kind: "rpc_host",
  })
  const opened = new Map<string, ThreadHostSession>()
  const sessionsDir = join(where.agentDir, "sessions", "--fake--")
  const writeSessionFiles = (): void => {
    mkdirSync(sessionsDir, { recursive: true })
    mkdirSync(where.elsewhere, { recursive: true })
    for (const thread of HOST_THREADS) {
      writeFileSync(
        join(sessionsDir, `2026-11-01T00-00-00-000Z_${thread}.jsonl`),
        `${JSON.stringify({ type: "session", id: thread, cwd: cwdOf(thread), timestamp: "2026-11-01T00:00:00Z" })}\n`,
      )
      const instant = new Date("2026-11-01T00:00:00Z")
      utimesSync(join(sessionsDir, `2026-11-01T00-00-00-000Z_${thread}.jsonl`), instant, instant)
    }
  }
  const durableOf = (routing: string, durable?: string): string => durable ?? routing.replace(/^rpc-/, "")
  const listView: NonNullable<ThreadHost["listView"]> = async (request = {}) => {
    const { result } = recorder.record("host", "list_sessions", { ...request })
    if (typeof given["listing_elapsed_ms"] === "number") where.advance?.(given["listing_elapsed_ms"])
    if (result === "pending") {
      where.advance?.(60000)
      throw new Error("fixture host did not answer before the deadline")
    }
    if (given["offline"] === true) throw new Error(`device_unavailable:${HOST_SOCKET}`)
    writeSessionFiles()
    if (Reflect.get(Object(result), "error") !== undefined) {
      const error = new Error(`device_unavailable:${HOST_SOCKET}`)
      if (request.offline !== true) throw error
      return { sessions: [], hosts: [{ socket: HOST_SOCKET, error }], disk: [] }
    }
    const names = (Reflect.get(Object(result), "names") as readonly string[] | undefined) ?? []
    const sessions = [
      ...opened.values(),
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
    openSession: async (request) => {
      recorder.record("host", "open_session", { ...request, permission_preset: request.permissionPreset })
      const id = request.durableSessionId ?? "created"
      const created = {
        ...session(id, request.name ?? "created"),
        sessionId: "created",
        durableSessionId: request.durableSessionId ?? "created",
        cwd: request.cwd ?? where.cwd,
        name: request.name ?? "created",
      }
      opened.set(id, created)
      return created
    },
    getMessages: async (sessionId) =>
      messagesOf(recorder.record("host", "get_messages", { thread: durableOf(sessionId), all: true }).result),
    unloadSession: async (route, durable, flags) => {
      const { result } = recorder.record("host", "unload_session", { thread: durableOf(route, durable), ...flags })
      return { outcome: "unloaded", ...Object(result) }
    },
    setSessionArchived: async (route, archived, durable) => {
      recorder.record("host", "set_session_archived", { thread: durableOf(route, durable), archived })
    },
    closeSession: async (route, durable, opts) => {
      const { result } = recorder.record("host", "close_session", { thread: durableOf(route, durable), ...opts })
      return (result ?? { outcome: "closed", dropped_deliveries: [] }) as Awaited<
        ReturnType<NonNullable<ThreadHost["closeSession"]>>
      >
    },
    watchSession: async (route, handlers, durable) => {
      recorder.record("host", "subscribe", { thread: durableOf(route, durable) })
      if (typeof given["advance"] === "number") where.advance?.(given["advance"])
      else if (given["watch"] === "pending") where.advance?.(10)
      else if (given["watch"] === "delivery") {
        handlers.record({ type: "agent_settled", turnId: "unrelated" })
        handlers.record({ type: "agent_end", turnId: "reply", clientMessageId: "d1" })
      } else if (given["watch"] === "done") handlers.record({ type: "agent_settled", turnId: "done" })
      else handlers.record({ type: "agent_settled", turnId: "turn-1" })
      return { kind: "ok", watch: { ended: new Promise(() => {}), stop: () => undefined } }
    },
    ...{
      getEntries: async (sessionId: string, page: Readonly<Record<string, unknown>>) => {
        const { maxBytes, ...fields } = page
        const { result } = recorder.record("host", "get_entries", {
          thread: durableOf(sessionId),
          ...fields,
          ...(maxBytes === undefined ? {} : { max_bytes: maxBytes }),
        })
        if (result && typeof result === "object" && "code" in result)
          throw Object.assign(new Error("get_entries"), { code: result.code })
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
    },
    getState: async (sessionId, durable) => {
      const { result } = recorder.record("host", "get_state", { thread: durableOf(sessionId, durable) })
      // A stated failure is a read that got no answer (a lost reply): the socket client throws it the same way.
      const failed = Reflect.get(Object(result), "code")
      if (typeof failed === "string") throw new Error(`${failed}: the reply to get_state was lost`)
      return {
        isStreaming: Reflect.get(Object(result), "turn") === "running" && !aborted.has(durableOf(sessionId, durable)),
        model: current,
        thinkingLevel,
        ...(given["engine"] as object),
        // #14939: a stated engine state (model, level, a switch held for compaction) is what the holder answers.
        ...(typeof result === "object" && result !== null ? engineState(result as Record<string, unknown>) : {}),
      }
    },
    capabilities: async () => {
      const { result } = recorder.record("host", "get_protocol_info", {})
      return (Reflect.get(Object(result), "capabilities") as readonly string[] | undefined) ?? []
    },
    prompt: unused("prompt"),
    interrupt: async (route, request, durable) => {
      const { result } = recorder.record("host", "abort", {
        thread: durableOf(route, durable),
        ...(request.turnId === undefined ? {} : { turn_id: request.turnId }),
      })
      if (result === "pending") {
        where.advance?.(60000)
        throw new Error("fixture control did not answer before the deadline")
      }
      aborted.add(durableOf(route, durable))
      return { interrupted: true }
    },
    // The guarded resume is one engine exchange on the holder's own attachment (control/resume.ts); the trace names it
    // by the record it ends with.
    resumeGuarded: async (sessionId, durable) => {
      recorder.record("host", "resume_session", { thread: durableOf(sessionId, durable) })
      return { kind: "ok", thread: durable, resumed: true, turn_started: true }
    },
    setSessionName: async (sessionId, name, durable) => {
      recorder.record("host", "rename_session", { thread: durableOf(sessionId, durable), name })
    },
    setModel: async (route, provider, id, durable, effectId) => {
      // The engine's effect ledger (senpi runSetModel, #14939): a repeated effect id is answered as a replay of the first
      // switch and switches nothing; another id is another switch.
      const replay = effectId !== undefined && effects.has(effectId)
      recorder.record("host", "set_model", {
        thread: durableOf(route, durable),
        model: `${provider}/${id}`,
        provider,
        id,
        ...(effectId === undefined ? {} : { effect: effectId }),
        ...(replay ? { replay: true } : {}),
      })
      if (replay) return { provider, id }
      if (effectId !== undefined) effects.add(effectId)
      current = { provider, id }
      return current
    },
    getAvailableModels: async () =>
      Array.isArray(given["models"]) ? given["models"].map((v) => modelOf(String(v))) : MODELS.map((m) => ({ ...m })),
    setThinkingLevel: async (route, level, scope, durable) => {
      const { result } = recorder.record("host", "set_thinking_level", {
        thread: durableOf(route, durable),
        level,
        ...(scope === undefined ? {} : { scope }),
      })
      const code = Reflect.get(Object(result), "code")
      if (code === "invalid_level" || code === "thinking_level_unsupported")
        throw new Error("thinking_level_unsupported:unsupported on fixture model")
      // An engine that takes the level runs on it: the state read after the switch shows it (#14939 reads the outcome).
      thinkingLevel = level
    },
    getAvailableThinkingLevels: async () => [...LEVELS],
    gateway: {
      wake: async (endpoint, ids) => {
        recorder.record("host", "wake", { thread: endpoint.durable_session_id })
        const admitted = []
        for (const delivery_id of ids) {
          const row = (await where.store?.deliveryView(delivery_id))?.row
          if (row === undefined || where.store === undefined) continue
          const kind = row.mode_requested === "steer" ? ("steered" as const) : ("started" as const)
          await where.store.recordOutcome({
            now: where.store.now(),
            delivery_id,
            self: { pid: 1, process_start_time: null, instance_id: "fixture", runtime_instance: null },
            outcome: { kind: "admitted", admission_kind: kind, turn_epoch: row.expected_turn_id ?? 1 },
          })
          admitted.push({ delivery_id, kind })
        }
        return { admitted }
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
