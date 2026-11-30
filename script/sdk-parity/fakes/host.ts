import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { callSignal } from "../../../packages/omo-senpi/src/components/call-budget/call-deadline"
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

const HOST_SOCKET = "/tmp/i-0123456789abcdef.sock"
const HOST_THREADS = ["t-1", "t-3"] as const
const ELSEWHERE_THREADS: readonly string[] = ["t-3"]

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
      recorder.record("host", "get_messages", { thread: durableOf(sessionId) })
      return []
    },
    getState: async (sessionId, durable) => {
      const { result } = recorder.record("host", "get_state", { thread: durableOf(sessionId, durable) })
      return { isStreaming: Reflect.get(Object(result), "turn") === "running" }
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
    // The session's catalog is the host given's `models` (provider/id), anthropic/m-1 when the scenario states none; a
    // switch is host.set_model {thread, model: provider/id}.
    setModel: async (sessionId, provider, modelId, durable) => {
      const { result } = recorder.record("host", "set_model", {
        thread: durableOf(sessionId, durable),
        model: `${provider}/${modelId}`,
      })
      return await answered(result, () => ({ provider, id: modelId }))
    },
    getAvailableModels: async () =>
      ((given["models"] as readonly string[] | undefined) ?? ["anthropic/m-1"]).map((model) => {
        const [provider = "", id = ""] = model.split("/")
        return { provider, id }
      }),
    // The engine refuses a level its model cannot run with the `thinking_level_unsupported:` reply local-control.ts maps.
    setThinkingLevel: async (sessionId, level, _scope, durable) => {
      const { result } = recorder.record("host", "set_thinking_level", { thread: durableOf(sessionId, durable), level })
      if (Reflect.get(Object(result), "code") === "invalid_level")
        throw new Error(`thinking_level_unsupported:Thinking level ${level} is not supported by the active model.`)
      await answered(result, () => undefined)
    },
    getAvailableThinkingLevels: async () => ["off", "minimal", "low", "medium", "high", "xhigh"],
    gateway: {
      wake: unused("gateway.wake"),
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
