import { preparesMutation } from "../call-budget/call-deadline"
import { closeLadder, SESSION_GONE } from "./control/close-ladder"
import { resumeLocalSocket } from "./control/resume-local-socket"
import { releaseReply, wakeReply } from "./gateway-replies"
import { localEntryPage } from "./local-entry-page"
import type { SurfaceDialer } from "./live-surface-dial"
import { watchOn } from "./live-surface-watch"
import type { ThreadHost, ThreadTranscriptEntry } from "./tools"
import type { ThreadSessionPort } from "./tools/ports"

/** How long past a graceful close's drain its answer may take to arrive (the teardown and the reply). */
const LADDER_ANSWER_MARGIN_MS = 5_000

export const sessionMethods = (
  dialer: SurfaceDialer,
  socket: string | undefined,
  send: <T>(type: string, data?: Record<string, unknown>, durableSessionId?: string) => Promise<T>,
): ThreadSessionPort & Required<Pick<ThreadSessionPort, "watchSession">> => {
  const { legacy, dialFor, keyRoot, callFrame, callOn } = dialer
  return {
    getEntries: (sessionId, page, durableId) => send("get_entries", { sessionId, ...page }, durableId),
    readEntryPage: async (sessionId, read) => {
      try {
        return await localEntryPage((request) => send("get_entries", { ...request, sessionId }), read)
      } catch (error) {
        if (error instanceof Error && error.message === "unsupported:get_entries") return { kind: "unsupported" }
        throw error
      }
    },
    getMessages: async (sessionId) =>
      (await send<{ messages: ThreadTranscriptEntry[] }>("get_messages", { sessionId })).messages,
    getState: (sessionId, durableId) => send("get_state", { sessionId }, durableId),
    resumeGuarded: async (routing, durable, stop) => {
      const path = socket ?? legacy
      const { tui, dial, secret } = await dialFor(path, "resume_session")
      if (tui) throw new Error("unsupported:resume_session")
      return resumeLocalSocket(path, routing, durable, dial, secret, keyRoot, stop)
    },
    watchSession: (sessionId, handlers) => watchOn(dialer, socket ?? legacy, sessionId, handlers),
    prompt: (sessionId, message, options, durableId) => send("prompt", { sessionId, message, ...options }, durableId),
    interrupt: preparesMutation((sessionId, request, durableId) =>
      send("interrupt", { sessionId, ...request }, durableId),
    ),
    setSessionName: preparesMutation(async (sessionId, name, durableId) => {
      await send("set_session_name", { sessionId, name }, durableId)
    }),
    setSessionArchived: preparesMutation(async (sessionId, archived, durableId) => {
      await send("set_session_archived", { sessionId, archived }, durableId)
    }),
    // `scope: "session"` switches only this session; without it the engine persists the device's default model.
    setModel: preparesMutation((sessionId, provider, modelId, durableId, effectId) =>
      send(
        "set_model",
        { sessionId, provider, modelId, scope: "session", ...(effectId === undefined ? {} : { effectId }) },
        durableId,
      ),
    ),
    getAvailableModels: async (sessionId) => {
      const { models } = await send<{ models: Awaited<ReturnType<ThreadHost["getAvailableModels"]>> }>(
        "get_available_models",
        { sessionId },
      )
      return models.map(({ provider, id, name }) => ({ provider, id, ...(name === undefined ? {} : { name }) }))
    },
    setThinkingLevel: preparesMutation(async (sessionId, level, scope, durableId) => {
      await send("set_thinking_level", { sessionId, level, ...(scope === "turn" ? { scope } : {}) }, durableId)
    }),
    getAvailableThinkingLevels: async (sessionId) =>
      (await send<{ levels: string[] }>("get_available_thinking_levels", { sessionId })).levels,
    wake: async (sessionId, deliveryIds, durableId) =>
      wakeReply(await send<{ admitted?: unknown }>("wake", { sessionId, delivery_ids: [...deliveryIds] }, durableId)),
    releaseSession: async (sessionId, release, durableId) =>
      releaseReply(
        await callFrame(socket ?? legacy, "release_session", { sessionId, ...release }, undefined, durableId),
      ),
    // Every rung of the ladder is sent attached (`durableId`), the `get_state` probe included although the host exempts
    // that read from its gate: the probe's attach itself answers whether the engine still holds the session.
    unloadSession: preparesMutation((sessionId, durableId, { clear_queue, ...options }) =>
      send("unload_session", { sessionId, ...options, clearQueue: clear_queue }, durableId),
    ),
    closeSession: preparesMutation((sessionId, durableId, options) =>
      closeLadder(
        sessionId,
        async ({ type, ...data }, record) => {
          try {
            return {
              kind: "ok",
              data:
                // A graceful close is answered when the drain ends (omo#14313): its request outlives the drain it names,
                // whatever this endpoint's own bound is (a terminal's is 1.5 s).
                record?.waitMs !== undefined
                  ? await callOn<Record<string, unknown>>(
                      socket ?? legacy,
                      String(type),
                      data,
                      record.waitMs + LADDER_ANSWER_MARGIN_MS,
                      durableId,
                    )
                  : type === "get_state"
                    ? await callOn<Record<string, unknown>>(
                        socket ?? legacy,
                        "get_state",
                        data,
                        undefined,
                        durableId,
                        true,
                      )
                    : // The host's own capabilities, read the way every connection opens (an observing read, no fence).
                      type === "get_protocol_info"
                      ? await callOn<Record<string, unknown>>(socket ?? legacy, "get_protocol_info", { observe: true })
                      : await send<Record<string, unknown>>(String(type), data, durableId),
            }
          } catch (error) {
            const reason = error instanceof Error ? error.message.slice(0, Math.max(0, error.message.indexOf(":"))) : ""
            if (SESSION_GONE.has(reason)) return { kind: "gone", reason }
            throw error
          }
        },
        options,
      ),
    ),
  }
}
