import { commandWaitMs } from "../call-budget/call-deadline"
import { authenticateRpcHost, withRpcSocket, type RpcObject } from "@oh-my-opencode/senpi-task/rpc-socket-client"
import type { SessionWatchHandlers, SessionWatchOutcome } from "./control/wait-settled"
import type { SurfaceDialer } from "./live-surface-dial"
import { OBSERVE, record, REQUEST_TIMEOUT_MS, TUI_REQUEST_TIMEOUT_MS } from "./live-surface-wire"
import type { JsonObject } from "./remote/ports"

/**
 * The records a waiting `thread_read` reads off a session's stream: its run's start and settle. Never the streamed
 * deltas, and never `agent_end`, which carries the run's whole message list; the status stream says when a run ends.
 */
const WATCHED_RECORDS = ["agent_start", "turn_start", "agent_settled"]

/**
 * One session followed on its endpoint's observing `subscribe_sessions` stream (what `monitor({ type: "rpc" })`
 * reads): the snapshot row is where the watch starts, each later `session_status` is a status change, and the run's
 * own records arrive mirrored. The connection is never an attachment, so it holds no session and resets no idle window.
 * The engine's records name no turn: while the session runs, one observing `get_state` reads its `currentTurnId`
 * (the id `prompt` answered with), and the run records forwarded after it carry that id. That read can land after a
 * fast run ended or a later one began, so its turn is taken only when its `lifecycle.runId` is the run whose
 * `agent_start` the stream showed; with no `agent_start` seen, only from a state that is still streaming.
 */
export async function watchOn(
  { dialFor, callOn, keyRoot }: SurfaceDialer,
  socket: string,
  sessionId: string,
  handlers: SessionWatchHandlers,
): Promise<SessionWatchOutcome> {
  const { tui, dial, secret } = await dialFor(socket, "subscribe_sessions")
  let end!: (reason: string) => void
  const ended = new Promise<string>((resolveEnd) => {
    end = resolveEnd
  })
  let previous: string | undefined
  let turn: string | undefined
  // The run whose `agent_start` the stream showed and that has not settled yet.
  let startedRun: string | undefined
  const runOf = (entry: RpcObject) =>
    entry.type === "agent_start" && typeof entry.runId === "string" ? entry.runId : undefined
  const currentTurn = async (): Promise<string | undefined> => {
    const state = await callOn<Record<string, unknown>>(socket, "get_state", { sessionId, ...OBSERVE })
    const current =
      typeof state.currentTurnId === "string" && state.currentTurnId !== "" ? state.currentTurnId : undefined
    const run = readFor()
    if (run === null) return undefined
    const lifecycle = record(state.lifecycle) ? state.lifecycle : {}
    if (run !== undefined) return lifecycle.runId === run ? current : undefined
    return state.isStreaming === true ? current : undefined
  }
  // The run a turn-id read is for: the one already seen starting, else the first one a held record starts; null when a
  // held settle shows the run ended before any start, so no id the read returns can be its own.
  const readFor = (): string | undefined | null => {
    if (startedRun !== undefined) return startedRun
    for (const entry of held ?? []) {
      if (entry.type === "agent_settled") return null
      const run = runOf(entry)
      if (run !== undefined) return run
    }
    return undefined
  }
  // Records that arrive while the snapshot or a running turn's id is still being read are held, then applied in order.
  let held: RpcObject[] | undefined = []
  // `apply` may hold again (a run starting mid-release); what is left goes ahead of anything that arrives later.
  const holding = (): RpcObject[] | undefined => held
  const release = () => {
    const queued = held ?? []
    held = undefined
    while (queued.length > 0 && holding() === undefined) apply(queued.shift() as RpcObject)
    holding()?.unshift(...queued)
  }
  const apply = (entry: RpcObject) => {
    if (entry.sessionId !== sessionId) return
    startedRun = entry.type === "agent_settled" ? undefined : (runOf(entry) ?? startedRun)
    if (entry.type !== "session_status")
      return handlers.record(
        (turn === undefined || "turnId" in entry ? entry : { ...entry, turnId: turn }) as JsonObject,
      )
    if (typeof entry.status !== "string") return
    if (entry.status === "running" && previous !== "running") {
      turn = undefined
      held ??= []
      void currentTurn()
        .catch(() => undefined)
        .then((current) => {
          turn = current
          release()
        })
    }
    const cause = entry.lastChange
    handlers.status?.({
      from: previous,
      to: entry.status,
      derived: false,
      ...(record(cause) && typeof cause.cause === "string" ? { cause: cause.cause } : {}),
    })
    previous = entry.status
    if (entry.status === "closed") end("session_closed")
  }
  let opened!: (outcome: SessionWatchOutcome) => void
  const answer = new Promise<SessionWatchOutcome>((resolveAnswer) => {
    opened = resolveAnswer
  })
  const conversation = withRpcSocket(
    socket,
    {
      connect: dial,
      secret,
      // The watch is stopped by its own waiter; only its opening requests are bounded by the call's budget.
      timeoutMs: commandWaitMs(tui ? TUI_REQUEST_TIMEOUT_MS : REQUEST_TIMEOUT_MS),
      listen: {
        frame: (entry) => (held === undefined ? apply(entry) : held.push(entry)),
        closed: () => end("connection_closed"),
      },
    },
    async (request) => {
      if (!tui)
        if (secret === undefined) await authenticateRpcHost(request, socket, keyRoot)
        else await request({ type: "get_protocol_info", ...OBSERVE })
      const reply = await request({
        type: "subscribe_sessions",
        sessions: { ids: [sessionId] },
        mirror: WATCHED_RECORDS,
        ...OBSERVE,
      })
      if (reply.success !== true || !record(reply.data)) {
        opened({ kind: "refused", reason: String(reply.errorCode ?? reply.error ?? "subscribe_refused") })
        return
      }
      const snapshot = Array.isArray(reply.data.snapshot) ? reply.data.snapshot : []
      const row = snapshot.find((candidate) => record(candidate) && candidate.sessionId === sessionId)
      const status = record(row) && typeof row.status === "string" ? row.status : undefined
      previous = status
      if (status === "running") turn = await currentTurn().catch(() => undefined)
      release()
      let stop!: () => void
      const stopped = new Promise<void>((resolveStop) => {
        stop = resolveStop
      })
      opened({
        kind: "ok",
        watch: {
          ended,
          ...(status === undefined
            ? {}
            : { initial: { status, ...(turn === undefined ? {} : { currentTurnId: turn }) } }),
          stop: () => {
            end("stopped")
            stop()
          },
        },
      })
      await Promise.race([stopped, ended])
    },
  )
  return await Promise.race([
    answer,
    conversation.then(
      () => answer,
      (error: unknown) => {
        end("connection_closed")
        throw error
      },
    ),
  ])
}
