import { resolve } from "node:path"
import { authRequiredError, resolveRpcSocketTransport } from "@oh-my-opencode/senpi-task/rpc-socket-client"
import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import { LEGACY_TUI_COMMANDS, tuiCommandsFrom } from "./endpoint-controls"
import { isTuiControlSocket, type EndpointKind } from "./endpoint-registry"
import { requestFrame } from "./live-surface-request"
import {
  dataRecord,
  record,
  TUI_REQUEST_TIMEOUT_MS,
  type RpcFrame,
  type ThreadSocketConnect,
} from "./live-surface-wire"
import { holderVersion } from "./tools/thread-state"

/** The commands any terminal control endpoint answers, an older one included (senpi before its session controls). */
export const TUI_ENDPOINT_COMMANDS: ReadonlySet<string> = LEGACY_TUI_COMMANDS

/** The engine version a host's get_protocol_info names: its engine's own, else its package's (an older host). */
export function engineVersionOf(protocol: unknown): string | undefined {
  if (!record(protocol)) return undefined
  // omo-relay-spec #314: the engine's own version when the key is present, the legacy serverVersion only when it is absent.
  return holderVersion("engineVersion" in protocol ? protocol.engineVersion : protocol.serverVersion).engine_version
}

/**
 * `dialFor` found nothing to dial: the host's socket file (POSIX) or its pipe record, `<socket>.secret` (Windows), is
 * gone, and a host removes it when it exits. It answers `device_unavailable:<socket>` as any unavailable host does.
 */
export class HostGone extends Error {
  constructor(socket: string) {
    super(`device_unavailable:${socket}`)
  }
}

type DialerInput = {
  readonly connect: ThreadSocketConnect
  readonly legacy: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly exists: (path: string) => boolean
  readonly platform: NodeJS.Platform
  readonly readSecret: (socket: string) => Uint8Array
  readonly keyRoot: string | undefined
}

export type SurfaceDialer = ReturnType<typeof createSurfaceDialer>

export function createSurfaceDialer({ connect, legacy, env, exists, platform, readSecret, ...options }: DialerInput) {
  // What serves each socket, as the last enumeration said; a socket's name decides before that.
  const kinds = new Map<string, EndpointKind>()

  // What each terminal answered get_protocol_info with: the commands it accepts beyond the read-mostly set.
  // A terminal's engine is its process's: one answer per socket holds for the socket's life, its version with it.
  const tuiCommands = new Map<string, ReadonlySet<string>>()
  const tuiVersions = new Map<string, string>()
  const learnTuiCommands = async (socket: string): Promise<ReadonlySet<string>> => {
    const known = tuiCommands.get(resolve(socket))
    if (known !== undefined) return known
    const info = await callFrame(socket, "get_protocol_info", {}, TUI_REQUEST_TIMEOUT_MS)
    const commands = tuiCommandsFrom(info.success === true ? info.data : undefined)
    const version = engineVersionOf(info.success === true ? info.data : undefined)
    if (version !== undefined) tuiVersions.set(resolve(socket), version)
    tuiCommands.set(resolve(socket), commands)
    return commands
  }

  const kindOf = (socket: string): EndpointKind =>
    kinds.get(resolve(socket)) ?? (isTuiControlSocket(socket) ? "tui" : "rpc_host")

  const keyRoot = () => options.keyRoot ?? (env.SENPI_RPC_KEY_ROOT?.trim() || resolveAgentHome({ env }))

  /** How one command reaches `socket`: what serves it, the dialer, and the secret written first. */
  const dialFor = async (socket: string, type: string) => {
    const tui = kindOf(socket) === "tui"
    if (tui && !LEGACY_TUI_COMMANDS.has(type) && !(await learnTuiCommands(socket)).has(type))
      throw new Error(`unsupported:${type}`)
    let dial = connect
    let secret: Uint8Array | undefined
    if (tui) {
      if (!exists(socket)) throw new Error(`device_unavailable:${socket}`)
      try {
        secret = readSecret(socket)
      } catch {
        throw new Error(`device_unavailable:${socket}`)
      }
    } else {
      const transport = await resolveRpcSocketTransport(socket, platform)
      // On win32 the pipe is named from `<socket>.secret`: with no such record the host is gone. A record that is there
      // but could not be read whole (another process holds it, or the host is still writing it) does not prove that:
      // the host did not answer this time, and the call may be retried.
      if (transport === undefined)
        throw exists(`${socket}.secret`) ? new Error(`device_unavailable:${socket}`) : new HostGone(socket)
      if (platform !== "win32" && !exists(socket)) throw new HostGone(socket)
      secret = transport.secret
      if (transport.address !== socket) dial = () => connect(transport.address)
    }
    return { tui, dial, secret }
  }

  const callFrame = async (
    socket: string,
    type: string,
    data: Record<string, unknown> = {},
    timeoutMs?: number,
    durableSessionId?: string,
    openedName?: string,
    attached?: boolean,
    onProtocol?: (protocol: Record<string, unknown>) => void,
  ): Promise<RpcFrame> => {
    const { tui, dial, secret } = await dialFor(socket, type)
    const frame = await requestFrame(socket, { type, ...data }, dial, {
      timeoutMs: timeoutMs ?? (tui ? TUI_REQUEST_TIMEOUT_MS : undefined),
      secret,
      durableSessionId,
      openedName,
      ...(attached === true ? { attached } : {}),
      ...(onProtocol === undefined ? {} : { onProtocol }),
      rpcHost: !tui,
      keyRoot,
    })
    if (frame.success === false && (frame.errorCode ?? frame.error) === "auth_required") throw authRequiredError(socket)
    return frame
  }
  const callOn = async <T>(
    socket: string,
    type: string,
    data: Record<string, unknown> = {},
    timeoutMs?: number,
    durableSessionId?: string,
    attached?: boolean,
  ): Promise<T> =>
    dataRecord(await callFrame(socket, type, data, timeoutMs, durableSessionId, undefined, attached), type) as T
  const call = <T>(type: string, data: Record<string, unknown> = {}, durableSessionId?: string): Promise<T> =>
    callOn<T>(legacy, type, data, undefined, durableSessionId)

  const legacyResolved = resolve(legacy)
  const forgetSocket = (socket: string): void => {
    const resolved = resolve(socket)
    tuiCommands.delete(resolved)
    tuiVersions.delete(resolved)
  }
  const pruneSockets = (activeResolved: ReadonlySet<string>): void => {
    for (const socket of kinds.keys())
      if (socket !== legacyResolved && !activeResolved.has(socket)) kinds.delete(socket)
    for (const socket of tuiCommands.keys())
      if (socket !== legacyResolved && !activeResolved.has(socket)) tuiCommands.delete(socket)
    for (const socket of tuiVersions.keys())
      if (socket !== legacyResolved && !activeResolved.has(socket)) tuiVersions.delete(socket)
  }

  return {
    legacy,
    platform,
    exists,
    kinds,
    tuiVersions,
    learnTuiCommands,
    forgetSocket,
    pruneSockets,
    keyRoot,
    dialFor,
    callFrame,
    callOn,
    call,
  }
}
