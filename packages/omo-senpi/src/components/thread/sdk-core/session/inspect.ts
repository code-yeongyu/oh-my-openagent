import type { Static } from "typebox"
import type * as input from "../../../omo-sdk/contract/inputs/threads-read"
import type * as result from "../../../omo-sdk/contract/results/threads"
import { unlessAborted } from "../../../call-budget/call-deadline"
import { handleOf, sessionDetail, SendTurn, type JsonObject, type RemoteFailure } from "../../../remote"
import { locateControl, type LocatedControl } from "../../control/locate"
import { notLiveAnswer } from "../../control/not-live"
import { CANCELLED_BEFORE_START } from "../../control/receipts"
import { outcomeFailure } from "../../remote/outcome"
import { replyData } from "../../remote/remote-ops"
import { routingId, sessionPort, targetSession } from "../../tools/internals"
import type { ThreadHostView } from "../../tools/ports"
import type { ThreadToolResult } from "../../contracts"
import type { WaitGoal } from "../../control/wait-settled"
import { fail, thrown } from "../failures"
import type { SessionExecution } from "./execution"
import type { SessionInvocation } from "./operations"

type Live = Extract<LocatedControl, { kind: "control" }>
type Entries = Static<typeof input.ThreadsEntries>
type Inspection =
  result.ThreadEntriesResult | result.ThreadMessagesResult | result.ThreadGetResult | result.ThreadWaitResult
export type SessionAnswer = Inspection | ThreadToolResult | ReturnType<typeof remoteError>

function remoteError({ code, message, next_action, details }: RemoteFailure) {
  return { kind: "error", error: { code, message, next_action, details } } as const
}

/** The raw engine page has entry ids, not the transcript reader's cursor or its projected messages. */
function entryPage(thread: string, data: Readonly<Record<string, unknown>>): result.ThreadEntriesResult {
  if (!Array.isArray(data.entries)) throw new Error("Missing engine entries")
  const entries = data.entries.map((entry: JsonObject) => {
    if (typeof entry.id !== "string") throw new Error("Missing entry id")
    return { entry_id: entry.id, entry }
  })
  return {
    kind: "ok",
    thread,
    page: { entries, next_before: typeof data.next_before === "string" ? data.next_before : null },
  }
}

/** Observe before reading state. A send's own end, unlike idle, never follows from a quiet snapshot. */
function waitGoal({ from, until }: Pick<Static<typeof input.ThreadsWait>, "from" | "until">): WaitGoal {
  return (snapshot, settle, reject) => {
    if (from) {
      const anchor = new SendTurn(from.delivery_id)
      let turn = from.turn_id
      return {
        record: (record) => {
          const verdict = anchor.classify(record)
          const id = typeof record.turnId === "string" ? record.turnId : undefined
          if (verdict === "ours") turn ??= id
          if (
            verdict === "end" ||
            verdict === "over" ||
            verdict === "ran_out" ||
            (record.type === "agent_settled" && turn !== undefined && id === turn)
          )
            settle(verdict === "over" ? "running" : "idle", turn ?? id)
        },
        resynced: ({ settledTurns, state }) => {
          if (turn && settledTurns.includes(turn)) settle(state.status, turn)
        },
      }
    }
    const check = () => {
      void snapshot().then((state) => {
        if (state.isStreaming === true) return
        if (
          until !== "done" &&
          (Number(state.pendingMessageCount) > 0 ||
            [state.steering, state.followUp, state.ordered].some((queue) => Array.isArray(queue) && queue.length))
        )
          return
        settle("idle")
      }, reject)
    }
    return {
      opened: check,
      resynced: check,
      record: (record) => {
        if (record.type === "agent_settled" && until === "done")
          settle("idle", typeof record.turnId === "string" ? record.turnId : undefined)
        else if (record.type === "agent_idle") check()
      },
    }
  }
}

export function inspectSessions({ options, view }: SessionExecution) {
  const inspect = async (
    thread: string,
    call: SessionInvocation,
    read: (live: Live, current: ThreadHostView) => Promise<SessionAnswer>,
  ): Promise<SessionAnswer> => {
    const { signal } = call
    if (signal?.aborted) return CANCELLED_BEFORE_START
    const work = async () => {
      const current = await view({ offline: true })
      if (signal?.aborted) return CANCELLED_BEFORE_START
      const live = await locateControl(options, current, thread, undefined, call.callerId)
      if (signal?.aborted) return CANCELLED_BEFORE_START
      if (live.kind === "error") return live.result
      if (live.kind === "ended") return notLiveAnswer("control", live)
      return read(live, current)
    }
    try {
      if (!signal) return await work()
      return (await unlessAborted(work(), signal))?.value ?? CANCELLED_BEFORE_START
    } catch (error) {
      const code = error instanceof Error ? Reflect.get(error, "code") : undefined
      if (code === "entry_not_found" || code === "invalid_argument" || code === "invalid_request")
        return fail(
          "invalid_arguments",
          "The requested entry window is invalid.",
          "Check the entry ids and page bounds.",
        )
      return thrown(error, options.onUnexpected)
    }
  }
  const remote = options.remote
  return {
    get: ({ thread }: Static<typeof input.ThreadsGet>, call: SessionInvocation) =>
      inspect(thread, call, async ({ control, row }, current) => {
        const id = control.thread_id
        if (row && remote) {
          const reply = await remote.client.sessions.get(handleOf(row.device, row.session_id), { signal: call.signal })
          return reply.kind === "error" ? remoteError(reply) : { kind: "ok", thread: id, session: reply.value }
        }
        const held = targetSession(current, id)
        if (!held) return fail("not_found", "The host no longer holds the session.", "List threads again.")
        const data = await sessionPort(options, held).getState(routingId(held), id)
        const device = {
          id: "local",
          name: "here",
          self: true,
          online: true,
          platform: "",
          last_seen_ms: null,
          caps: { attach: true, machine: false, control: true },
        } as const
        const session = sessionDetail(handleOf(device.id, id), device, undefined, {
          sessionName: held.name,
          sessionId: id,
          cwd: held.cwd,
          sessionFile: held.sessionPath,
          ...data,
        })
        return { kind: "ok", thread: id, session }
      }),
    wait: ({ thread, deadline_ms = 600_000, ...goal }: Static<typeof input.ThreadsWait>, call: SessionInvocation) =>
      inspect(thread, call, async ({ control, row }) => {
        const id = control.thread_id
        if (goal.from && goal.from.thread !== thread && goal.from.thread !== id)
          return fail("invalid_arguments", "The send receipt names another thread.", "Pass that thread's receipt.")
        if (row && remote && !goal.from && goal.until === undefined) {
          const reply = await remote.client.sessions.wait(handleOf(row.device, row.session_id), {
            signal: call.signal,
            deadlineMs: deadline_ms,
          })
          return reply.kind === "error" ? remoteError(reply) : { kind: "ok", thread: id, wait: reply.value }
        }
        const wait = await control.waitSettled(deadline_ms, call.signal, waitGoal(goal))
        return { kind: "ok", thread: id, wait }
      }),
    messages: ({ thread }: Static<typeof input.ThreadsMessages>, call: SessionInvocation) =>
      inspect(thread, call, async ({ control }) => ({
        kind: "ok",
        thread: control.thread_id,
        messages: await control.getMessages(),
      })),
    entries: ({ thread, max_bytes, ...page }: Entries, call: SessionInvocation) =>
      inspect(thread, call, async ({ control, row }, current) => {
        const id = control.thread_id
        const window = max_bytes === undefined ? page : { ...page, maxBytes: max_bytes }
        if (row && remote) {
          if (page.since === undefined && page.limit === undefined && max_bytes === undefined) {
            const reply = await remote.client.sessions.read(handleOf(row.device, row.session_id), page, {
              signal: call.signal,
            })
            return reply.kind === "error" ? remoteError(reply) : { kind: "ok", thread: id, page: reply.value }
          }
          const reply = await remote.sessions.sessionCommand(row.device, row.session_id, {
            type: "get_entries",
            sessionId: row.session_id,
            ...window,
          })
          if (reply.kind !== "ok") return outcomeFailure(reply, row.device)
          return entryPage(id, replyData(reply.response))
        }
        const session = targetSession(current, id)
        const read = session && sessionPort(options, session).getEntries
        if (!session || !read) return fail("unsupported", "This host cannot page entries.", "Update the host.")
        return entryPage(id, await read(routingId(session), window, id))
      }),
  }
}
