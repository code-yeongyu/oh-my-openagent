import { statSync } from "node:fs"
import { WHOLE_TRANSCRIPT_MAX_BYTES } from "../reader"
import { callMutation } from "../../call-budget/call-deadline"
import { threadLink } from "../thread-link"
import { routingId, sessionPort, summary } from "../tools/internals"
import { threadRow } from "../tools/thread-row"
import { threadState } from "../tools/thread-state"
import type { ThreadHostSession, ThreadToolSurfaceOptions } from "../tools/ports"
import type { ThreadSummary } from "../contracts"
import { terminalClosesOnlyGracefully } from "./close-ladder"
import { interruptOver } from "./interrupt"
import { refusal } from "../refusal-texts"
import {
  refuse,
  refuseWith,
  sessionModelState,
  sessionPermissionPreset,
  SESSION_ONLY_THINKING_SCOPE,
  type SessionControl,
} from "./port"
import { waitForTurnEnd } from "./wait-settled"

const THINKING_LEVEL_UNSUPPORTED = "thinking_level_unsupported:"

const ARCHIVE_UNSUPPORTED = "unsupported:set_session_archived"

/** A thread this device's endpoint holds, controlled through the endpoint that listed it (`sessionPort`). */
export function createLocalControl(
  options: Pick<ThreadToolSurfaceOptions, "host" | "waitTimers">,
  session: ThreadHostSession,
  threadId: string,
  title: string,
  visible: () => readonly ThreadSummary[],
): SessionControl {
  const port = sessionPort(options, session)
  const routing = routingId(session)
  // get_messages serializes the whole context before any caller-side selection. Keep it only for
  // small files and older endpoints. Recheck at read time, after any wait for the turn to settle.
  const large = () =>
    session.sessionPath !== undefined &&
    (statSync(session.sessionPath, { throwIfNoEntry: false })?.size ?? 0) > WHOLE_TRANSCRIPT_MAX_BYTES
  const tooLarge = () =>
    refuse(
      "message_too_large",
      "The transcript exceeds the bounded live read window.",
      "Read the newest messages with limit: 1 on an updated host.",
      { reason: "transcript_too_large" },
    )
  return {
    thread_id: threadId,
    title,
    visible: async () => visible(),
    interrupt: (turnId) => {
      return interruptOver((request) => callMutation(port.interrupt, routing, request, threadId), turnId)
    },
    close: async (closeOptions) => {
      // A terminal closes its own session only gracefully, and then exits by itself (omo#14313).
      if (session.endpoint_kind === "tui" && closeOptions?.graceful !== true)
        throw terminalClosesOnlyGracefully(threadId, "close_session")
      if (port.closeSession === undefined)
        throw refuseWith(refusal("control.close_not_accepted", { thread: threadId }, { command: "close_session" }))

      return await callMutation(port.closeSession, routing, threadId, closeOptions)
    },
    setName: (name) => {
      return callMutation(port.setSessionName, routing, name, threadId)
    },
    getAvailableModels: async () => ({ models: await port.getAvailableModels(routing), held: false }),
    getModelState: async () => sessionModelState(await port.getState(routing, threadId)),
    getPermissionPreset: async () => sessionPermissionPreset(await port.getState(routing, threadId)),
    setModel: async (provider, id, options) => {
      const selected = await callMutation(port.setModel, routing, provider, id, threadId, options?.effectId)
      return { provider: selected.provider, id: selected.id }
    },
    getAvailableThinkingLevels: () => port.getAvailableThinkingLevels(routing),
    setThinkingLevel: async (level) => {
      try {
        await callMutation(port.setThinkingLevel, routing, level, SESSION_ONLY_THINKING_SCOPE, threadId)
      } catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith(THINKING_LEVEL_UNSUPPORTED)) throw error
        throw refuse(
          "thinking_level_unsupported",
          error.message.slice(THINKING_LEVEL_UNSUPPORTED.length),
          "Choose a level from the supported list and retry.",
          { level },
        )
      }
    },
    getMessages: () => {
      if (large()) throw tooLarge()
      return port.getMessages(routing)
    },
    readEntryPage: async (read) => {
      if (!large()) return { kind: "unsupported" }
      if (!port.readEntryPage) throw tooLarge()
      return port.readEntryPage(routing, read)
    },
    waitSettled: async (timeoutMs, signal) => {
      const { watchSession } = port
      if (watchSession === undefined)
        throw refuseWith(refusal("control.wait_unsupported", { thread: threadId }, { command: "subscribe_sessions" }))
      return await waitForTurnEnd(
        (handlers) => watchSession(routing, handlers, threadId),
        (reason) =>
          refuseWith(
            refusal("control.status_refused", { thread: threadId, reason }, { command: "subscribe_sessions", reason }),
          ),
        timeoutMs,
        signal,
        options.waitTimers,
      )
    },
    // The same rule thread_list applies: a queued or approval-waiting thread is mid-turn (tools/thread-state.ts).
    running: async () =>
      threadState({ archived: session.archived, held: true, activity: session.activity }) === "running" ||
      (await port.getState(routing)).isStreaming === true,
    setArchived: async (archived) => {
      const unsupported = () =>
        refuseWith(refusal("control.archive_unsupported", { thread: threadId }, { command: "set_session_archived" }))
      if (port.setSessionArchived === undefined) throw unsupported()
      try {
        await callMutation(port.setSessionArchived, routing, archived, threadId)
      } catch (error) {
        if (error instanceof Error && error.message === ARCHIVE_UNSUPPORTED) throw unsupported()
        throw error
      }
    },
    listed: async (archived) =>
      threadRow({ ...summary({ ...session, archived }), name: title, link: threadLink(threadId, title) }),
  }
}
