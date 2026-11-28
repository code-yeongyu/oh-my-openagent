import type { RpcTransportGoneError } from "@code-yeongyu/senpi"
import { log } from "@oh-my-opencode/utils"
import { loadSenpiBarrel } from "../../lazy/senpi-barrel"
import { engineAcceptsSpawnedBy } from "../engine-spawned-by"
import { HostUnavailableError } from "./daemon"
import {
  assertHostUsable,
  toWireOpen,
  type HostProtocolProbe,
  type HostRpcClient,
  type HostRpcClientFactory,
  type HostSessionOpenInput,
} from "./session-transport"
import { toOpenFailure } from "./session-wire"
import type { HostOpenStep } from "../in-process/child-handle"

interface SessionOpeningPorts {
  readonly socketPath: string
  readonly createClient: HostRpcClientFactory
  readonly probeProtocolInfo: HostProtocolProbe
  readonly socketAccepts: (socketPath: string) => Promise<boolean>
  readonly onDisconnect: (error: RpcTransportGoneError) => void
  readonly onEvent: (record: unknown) => void
  readonly bindClient: (client: HostRpcClient | undefined) => void
  /** Told each step as the open enters it, so a failure can name the step it stopped at. */
  readonly onStep?: (step: HostOpenStep) => void
}

/** Probe and open one child connection; preserve the host's refusal and profile contracts. */
export async function openHostSessionConnection(input: HostSessionOpenInput, ports: SessionOpeningPorts) {
  ports.onStep?.("probe")
  const probed = await ports.probeProtocolInfo(ports.socketPath)
  if (probed === undefined && (await ports.socketAccepts(ports.socketPath))) {
    throw new HostUnavailableError("host_busy", {
      fallbackAllowed: false,
      detail: "the daemon accepts connections but did not answer get_protocol_info",
    })
  }
  const identity = assertHostUsable(probed, input.retryFallback)
  ports.onStep?.("connect")
  const client = await ports.createClient({ socketPath: ports.socketPath, onDisconnect: ports.onDisconnect })
  client.onEvent(ports.onEvent)
  await client.start()
  ports.bindClient(client)
  // No capability names spawnedBy, so the host's engine version decides; an unproven host opens without it.
  const spawnedByHonored = engineAcceptsSpawnedBy(identity.engineVersion)
  if (!spawnedByHonored && input.spawnedBy !== undefined) {
    log("senpi-task host engine does not accept spawnedBy; opening the child without ancestry", {
      socket: ports.socketPath,
      engineVersion: identity.engineVersion,
    })
  }
  const wire = toWireOpen(spawnedByHonored ? input : withoutSpawnedBy(input))
  ports.onStep?.("open_session")
  const opened = await client.openSession(wire).catch(async (error: unknown) => {
    ports.bindClient(undefined)
    await client.stop()
    const { isTransportGoneError } = await loadSenpiBarrel()
    // A transport-gone open is a cut, not a host verdict (omo#14538): rethrow it raw so the open
    // failure keeps the step (`open_session`) and the socket, and the runner's busy-host
    // classification waits out a host whose socket still accepts and reopens the same path.
    // Wrapping it as host_unreachable here would hand a live-but-cut host to the dead-host path.
    if (isTransportGoneError(error)) throw error
    throw toOpenFailure(error, input.sessionPath)
  })
  return { opened, identity }
}

function withoutSpawnedBy(input: HostSessionOpenInput): HostSessionOpenInput {
  const { spawnedBy: _spawnedBy, ...rest } = input
  return rest
}
