import { resolve } from "node:path"
import type { GatewayEndpointPort, GatewayEndpointRef } from "./gateway/adapter"
import { releaseReply, wakeReply } from "./gateway-replies"
import type { SurfaceDialer } from "./live-surface-dial"
import type { KnownEndpoint } from "./live-surface-enumeration"
import type { EndpointListing } from "./live-surface-listing"

/**
 * The gateway's sender port. A delivery is announced with `wake` only - never `prompt`: on a host
 * the session is named by its routing id (resolved by durable id when the endpoint has none), a
 * terminal holds exactly one session and takes a session-less wake. `release_session` exists on
 * hosts only. A host session no live listing holds answers each command's typed not-routable result.
 */
export function createGatewayPort(
  { kinds, callOn, callFrame }: SurfaceDialer,
  listEndpoint: (endpoint: KnownEndpoint) => Promise<EndpointListing>,
): GatewayEndpointPort {
  /**
   * The routing id of an rpc_host session. A multi-session host refuses every session command that names
   * no session (`missing_session_id`), so an endpoint known only by its durable id (a session read from
   * disk, `thread locate`) is looked up in that host's own listing; null when no live session holds it.
   * A listing that fails throws, as the command itself would have.
   */
  const routingIdOf = async (endpoint: GatewayEndpointRef): Promise<string | null> => {
    if (endpoint.routing_id !== null) return endpoint.routing_id
    const listed = await listEndpoint({
      socket: endpoint.socket,
      paths: [],
      claimDirs: [],
      kind: endpoint.kind,
      verdict: {},
    })
    if (listed.failure !== undefined) throw listed.failure
    return (
      listed.sessions.find(
        (session) => session.durableSessionId === endpoint.durable_session_id && session.status !== "closed",
      )?.sessionId ?? null
    )
  }

  return {
    wake: async (endpoint, deliveryIds) => {
      kinds.set(resolve(endpoint.socket), endpoint.kind)
      const sessionId = endpoint.kind === "rpc_host" ? await routingIdOf(endpoint) : undefined
      if (sessionId === null) return { admitted: [], unroutable: "no_live_session" }
      const target = sessionId === undefined ? {} : { sessionId }
      return wakeReply(
        await callOn<{ admitted?: unknown }>(
          endpoint.socket,
          "wake",
          { ...target, delivery_ids: [...deliveryIds] },
          undefined,
          endpoint.durable_session_id,
        ),
      )
    },
    releaseSession: async (endpoint, request) => {
      if (endpoint.kind !== "rpc_host") throw new Error("unsupported:release_session")
      kinds.set(resolve(endpoint.socket), endpoint.kind)
      const sessionId = await routingIdOf(endpoint)
      if (sessionId === null) return { success: false, error: "unknown_session" }
      return releaseReply(
        await callFrame(
          endpoint.socket,
          "release_session",
          { sessionId, ...request },
          undefined,
          endpoint.durable_session_id,
        ),
      )
    },
  }
}
