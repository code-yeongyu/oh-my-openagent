import type { RpcTransportGoneError } from "@code-yeongyu/senpi"
import { log } from "@oh-my-opencode/utils"
import { loadSenpiBarrel } from "../../lazy/senpi-barrel"
import {
  engineAcceptsSpawnedBy,
  engineRefusesProviderRequestsAt,
  PROVIDER_REFUSAL_MIN_ENGINE_VERSION,
} from "../engine-spawned-by"
import { HostUnavailableError } from "./daemon"
import {
  assertHostUsable,
  toWireOpen,
  type HostProtocolProbe,
  type HostRpcClient,
  type HostRpcClientFactory,
  type HostSessionOpenInput,
} from "./session-transport"
import { HostSessionDetachedError, toOpenFailure } from "./session-wire"

interface SessionOpeningPorts {
  readonly socketPath: string
  readonly keyRoot: string
  readonly createClient: HostRpcClientFactory
  readonly probeProtocolInfo: HostProtocolProbe
  readonly socketAccepts: (socketPath: string) => Promise<boolean>
  readonly onDisconnect: (error: RpcTransportGoneError) => void
  readonly onEvent: (record: unknown) => void
  /** False when the owner was released while this connection was still dialing: the open must not go on. */
  readonly bindClient: (client: HostRpcClient | undefined) => boolean
}

/** Probe and open one child connection; preserve the host's refusal and profile contracts. */
export async function openHostSessionConnection(input: HostSessionOpenInput, ports: SessionOpeningPorts) {
  const probed = await ports.probeProtocolInfo(ports.socketPath)
  if (probed === undefined && (await ports.socketAccepts(ports.socketPath))) {
    throw new HostUnavailableError("host_busy", {
      fallbackAllowed: false,
      detail: "the daemon accepts connections but did not answer get_protocol_info",
    })
  }
  const identity = assertHostUsable(probed, input.retryFallback, input.persona)
  // No capability names spawnedBy, so the host's engine version decides; an unproven host opens without it.
  const spawnedByHonored = engineAcceptsSpawnedBy(identity.engineVersion)
  // With task.allowedProviders set the child's provider gate keys on its ancestry (omo#10378): a host that would drop
  // it never opens the child. The child may still run as its own process, whose launch makes the same demand.
  if (input.requireSpawnedBy === true && (!spawnedByHonored || input.spawnedBy === undefined)) {
    throw new HostUnavailableError("capability", {
      fallbackAllowed: true,
      detail:
        input.spawnedBy === undefined
          ? "task.allowedProviders is set and the child has no spawn ancestry to record"
          : `task.allowedProviders is set and this host's engine (${identity.engineVersion ?? "unknown"}) cannot record the child's spawn ancestry`,
    })
  }
  // The host's engine runs the child, so its version decides whether the child can hold the list (omo#16617).
  if (input.requireSpawnedBy === true && !engineRefusesProviderRequestsAt(identity.engineVersion)) {
    throw new HostUnavailableError("capability", {
      fallbackAllowed: true,
      detail: `task.allowedProviders is set and this host's engine (${identity.engineVersion ?? "unknown"}) predates senpi ${PROVIDER_REFUSAL_MIN_ENGINE_VERSION}, so the child could not refuse a provider request outside the list`,
    })
  }
  const client = await ports.createClient({
    socketPath: ports.socketPath,
    onDisconnect: ports.onDisconnect,
    keyRoot: ports.keyRoot,
  })
  client.onEvent(ports.onEvent)
  await client.start().catch((error: unknown) => {
    if (!missedHandshake(error)) throw error
    throw new HostUnavailableError("host_busy", {
      fallbackAllowed: false,
      detail: `the daemon answered its probe but not the session connection's handshake: ${error.message}`,
    })
  })
  // A release during the probe or the dial found no client to stop; this connection is the one it meant to end.
  if (!ports.bindClient(client)) {
    await client.stop()
    throw new HostSessionDetachedError("open_session")
  }
  if (!spawnedByHonored && input.spawnedBy !== undefined) {
    log("senpi-task host engine does not accept spawnedBy; opening the child without ancestry", {
      socket: ports.socketPath,
      engineVersion: identity.engineVersion,
    })
  }
  const wire = toWireOpen(spawnedByHonored ? input : withoutSpawnedBy(input))
  const opened = await client.openSession(wire).catch(async (error: unknown) => {
    ports.bindClient(undefined)
    await client.stop()
    const { isTransportGoneError } = await loadSenpiBarrel()
    if (isTransportGoneError(error)) {
      throw new HostUnavailableError("host_unreachable", {
        fallbackAllowed: false,
        detail: `the host went away during open_session: ${error instanceof Error ? error.message : String(error)}`,
      })
    }
    throw toOpenFailure(error, input.sessionPath)
  })
  return { opened, identity }
}

/**
 * The engine client's second handshake ran out: the supervisor's typed `host_overloaded`, or no answer within the
 * engine's `SOCKET_HANDSHAKE_TIMEOUT_MS`. The host proved itself to the probe a moment ago, so it is busy, not gone.
 */
function missedHandshake(error: unknown): error is Error {
  if (!(error instanceof Error)) return false
  if ("code" in error) return error.code === "host_overloaded"
  return error.message.startsWith("RPC authentication timed out on ")
}

function withoutSpawnedBy(input: HostSessionOpenInput): HostSessionOpenInput {
  const { spawnedBy: _spawnedBy, ...rest } = input
  return rest
}
