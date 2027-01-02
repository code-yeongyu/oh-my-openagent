import { createConnection, type Socket } from "node:net"
import { LocalApiError } from "@oh-my-opencode/device-service-core/device-service"
import { AttachClosedError } from "../../../../device-service-core/src/wire"
import type { createLiveThreadSurface, LiveThreadSurfaceOptions } from "../thread/live-surface"
import type { ThreadSocketConnect } from "../thread/live-surface-wire"
import { engineErrorCode, NOT_LISTED } from "./codes"
import { createLocalAttach, type LocalAttachTarget } from "./local-attach"
import { localOwner } from "./local-owner"
import { createLocalSessions } from "./local-sessions"
import type { FindTranscript } from "./local-transcript"

/**
 * The public client's private engine leg, loaded from the thread client sidecar. It gets the live surface passed in: the
 * launcher loads admin.ts at its start, and importing the surface here would install the refusal texts there and hide a
 * sidecar that cannot be loaded.
 */
export function ownDeviceOn(
  {
    liveSurface,
    transcripts,
  }: { readonly liveSurface: typeof createLiveThreadSurface; readonly transcripts: FindTranscript },
  engine: { readonly agentDir: string; readonly socket?: string } | undefined,
  // The SDK and its lazy sidecar have separate copies of the error classes. These are the SDK's.
  {
    LocalApiError: ApiError,
    AttachClosedError: ClosedError,
  }: { readonly LocalApiError: typeof LocalApiError; readonly AttachClosedError: typeof AttachClosedError },
) {
  const translate = (error: unknown): never => {
    if (error instanceof ApiError) throw error
    if (error instanceof AttachClosedError)
      throw new ClosedError("The engine could not complete the request.", { written: error.written })
    throw new ApiError(
      error instanceof LocalApiError ? error.code : "closed",
      (error instanceof LocalApiError ? engineErrorCode(error.reason) : undefined) ??
        "The engine could not complete the request.",
    )
  }
  if (engine && !engine.agentDir.trim()) throw new ApiError("invalid_request", "An engine needs an agent directory.")
  const options: LiveThreadSurfaceOptions =
    engine === undefined
      ? {}
      : {
          env: { OMO_CODING_AGENT_DIR: engine.agentDir },
          socket: engine.socket,
          keyRoot: engine.agentDir,
        }
  // Each lookup reads the registry itself: an answer from the process cache may predate the endpoint that holds the
  // session, and a miss would then be a false not_found.
  const surface = (connect: ThreadSocketConnect) =>
    liveSurface(undefined, { ...options, enumerations: new Map(), connect })
  const sessions = createLocalSessions(async (connect) => surface(connect), { ownDevice: true, transcripts })
  const attach = async (target: LocalAttachTarget, signal?: AbortSignal) => {
    const sockets = new Set<Socket>()
    const cancel = () => {
      for (const socket of sockets) socket.destroy()
    }
    const connect = (address: string) => {
      signal?.throwIfAborted()
      const socket = createConnection(address)
      sockets.add(socket)
      socket.once("close", () => sockets.delete(socket))
      return socket
    }
    signal?.addEventListener("abort", cancel, { once: true })
    try {
      const { owner } = await localOwner(async () => surface(connect), target.durableId, {
        requireOperator: true,
        signal,
      })
      if (owner === "listing_incomplete") throw new ApiError("closed", "listing_incomplete")
      if (owner === "not_found") throw new LocalApiError("session_not_found", NOT_LISTED)
      if (owner.endpoint_kind === "tui") throw new LocalApiError("unsupported", "A terminal cannot be attached.")
      if (!owner.socket) throw new ApiError("closed", "listing_incomplete")
      const attached = await createLocalAttach({ socket: owner.socket, keyRoot: engine?.agentDir, connect })(target)
      return {
        ...attached,
        read: (page: Parameters<typeof attached.read>[0]) => attached.read(page).catch(translate),
        command: (...asked: Parameters<typeof attached.command>) => attached.command(...asked).catch(translate),
      }
    } catch (error) {
      return translate(error)
    } finally {
      signal?.removeEventListener("abort", cancel)
    }
  }
  return { sessions, attach }
}
