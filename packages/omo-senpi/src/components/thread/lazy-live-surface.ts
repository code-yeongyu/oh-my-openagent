import { preparesMutation } from "../call-budget/call-deadline"
import type { SenpiExtensionAPI } from "../../extension/types"
import type { LiveThreadSurface, LiveThreadSurfaceOptions } from "./live-surface"
import { resolveThreadSocket } from "./live-surface-paths"
import type { ThreadSessionPort } from "./tools/ports"

export type LazyLiveThreadSurfaceOptions = LiveThreadSurfaceOptions & {
  readonly loadRuntime?: () => Promise<Pick<typeof import("./live-surface"), "createLiveThreadSurface">>
  /** The error a failed load is answered with; absent, `device_unavailable:<socket>`, which the thread tools classify. */
  readonly loadFailure?: (cause: unknown) => Error
}

/** Registration stays synchronous; the RPC client is constructed on the first async operation and rebuilt after a failed one. */
export function createLazyLiveThreadSurface(
  pi: SenpiExtensionAPI | undefined,
  options: LazyLiveThreadSurfaceOptions = {},
): LiveThreadSurface {
  const socket = options.socket ?? resolveThreadSocket(options.env)
  let runtime: Promise<LiveThreadSurface> | undefined
  const loadRuntime = options.loadRuntime ?? (() => import("#omo-thread-client-runtime"))
  // Concurrent callers share one attempt. A failed attempt is not cached: the next call loads again,
  // so a transient import or construction failure does not last until restart. The failure reads as
  // device_unavailable for this socket, which the thread tools already classify.
  const load = () =>
    (runtime ??= loadRuntime()
      .then(({ createLiveThreadSurface }) => createLiveThreadSurface(pi, { ...options, socket }))
      .catch((error: unknown) => {
        runtime = undefined
        throw options.loadFailure?.(error) ?? new Error(`device_unavailable:${socket}`, { cause: error })
      }))
  const sessionPort = (endpoint?: string): ThreadSessionPort & Required<Pick<ThreadSessionPort, "watchSession">> => {
    const target = async () => {
      const host = await load()
      return endpoint === undefined ? host : host.endpoint(endpoint)
    }
    return {
      getEntries: async (sessionId, page, durableId) => {
        const port = await target()
        if (!port.getEntries) throw new Error("unsupported:get_entries")
        return port.getEntries(sessionId, page, durableId)
      },
      readEntryPage: async (sessionId, read) => {
        const port = await target()
        return port.readEntryPage?.(sessionId, read) ?? { kind: "unsupported" }
      },
      getMessages: async (sessionId) => {
        const port = await target()
        return await port.getMessages(sessionId)
      },
      getState: async (sessionId) => {
        const port = await target()
        return await port.getState(sessionId)
      },
      prompt: async (sessionId, message, options, durableId) => {
        const port = await target()
        return await port.prompt(sessionId, message, options, durableId)
      },
      interrupt: preparesMutation(async (sessionId, request, durableId) => {
        const port = await target()
        return await port.interrupt(sessionId, request, durableId)
      }),
      setSessionName: preparesMutation(async (sessionId, name, durableId) => {
        const port = await target()
        return await port.setSessionName(sessionId, name, durableId)
      }),
      setSessionArchived: preparesMutation(async (sessionId, archived, durableId) => {
        const port = await target()
        if (port.setSessionArchived === undefined) throw new Error("unsupported:set_session_archived")
        return await port.setSessionArchived(sessionId, archived, durableId)
      }),
      setModel: preparesMutation(async (sessionId, provider, modelId, durableId, effectId) => {
        const port = await target()
        return await port.setModel(sessionId, provider, modelId, durableId, effectId)
      }),
      getAvailableModels: async (sessionId) => {
        const port = await target()
        return await port.getAvailableModels(sessionId)
      },
      setThinkingLevel: preparesMutation(async (sessionId, level, scope, durableId) => {
        const port = await target()
        return await port.setThinkingLevel(sessionId, level, scope, durableId)
      }),
      getAvailableThinkingLevels: async (sessionId) => {
        const port = await target()
        return await port.getAvailableThinkingLevels(sessionId)
      },
      wake: async (sessionId, deliveryIds, durableId) => {
        const port = await target()
        if (port.wake === undefined) throw new Error("unsupported:wake")
        return await port.wake(sessionId, deliveryIds, durableId)
      },
      releaseSession: async (sessionId, request, durableId) => {
        const port = await target()
        if (port.releaseSession === undefined) throw new Error("unsupported:release_session")
        return await port.releaseSession(sessionId, request, durableId)
      },
      unloadSession: preparesMutation(async (sessionId, durableId, options) => {
        const port = await target()
        if (!port.unloadSession) throw new Error("unsupported:unload_session")
        return port.unloadSession(sessionId, durableId, options)
      }),
      closeSession: preparesMutation(async (sessionId, durableId, options) => {
        const port = await target()
        if (port.closeSession === undefined) throw new Error("unsupported:close_session")
        return await port.closeSession(sessionId, durableId, options)
      }),
      watchSession: async (sessionId, handlers, durableId) => {
        const port = await target()
        if (port.watchSession === undefined) throw new Error("unsupported:subscribe_sessions")
        return await port.watchSession(sessionId, handlers, durableId)
      },
    }
  }
  return {
    socket,
    ...sessionPort(),
    listSessions: async () => (await load()).listSessions(),
    openSession: preparesMutation(async (params) => (await load()).openSession(params)),
    listView: async (request) => (await load()).listView(request),
    listTarget: async (durableId, endpoint) => (await load()).listTarget(durableId, endpoint),
    endpoint: (socket) => sessionPort(socket),
    gateway: {
      wake: async (endpoint, deliveryIds) => (await load()).gateway.wake(endpoint, deliveryIds),
      releaseSession: async (endpoint, request) => {
        const gateway = (await load()).gateway
        if (gateway.releaseSession === undefined) throw new Error("unsupported:releaseSession")
        return await gateway.releaseSession(endpoint, request)
      },
    },
  }
}
