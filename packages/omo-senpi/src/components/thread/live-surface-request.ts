import { callSignal, commandWaitMs, dispatchCall } from "../call-budget/call-deadline"
import { authenticateRpcHost, withRpcSocket, type RpcRequest } from "@oh-my-opencode/senpi-task/rpc-socket-client"
import { fencedCommand } from "./attachment-fence"
import { dataRecord, record, REQUEST_TIMEOUT_MS, type RpcFrame, type ThreadSocketConnect } from "./live-surface-wire"

type RequestOptions = {
  readonly timeoutMs?: number
  readonly secret?: Uint8Array
  readonly keyRoot: () => string
  readonly durableSessionId?: string
  readonly openedName?: string
  readonly rpcHost?: boolean
  /** An exempt read sent attached anyway (`attachment-fence.ts`): the close ladder's "still held" probe. */
  readonly attached?: boolean
  /** Receives the host's `get_protocol_info` answer the connection opened with (rpc_host only); a listing reads its version. */
  readonly onProtocol?: (protocol: Record<string, unknown>) => void
}

/**
 * One request, one correlated response. The multi-session host writes other lines on the same
 * connection before the reply: the `open_session` admission notice (`{type:"queued",
 * for_request:<our id>}`, deliberately NOT carrying the response id so a client that settles by
 * id never takes it for the reply) and connection-wide broadcasts (`agent_start`,
 * `session_opened`, ...). Only the frame whose `id` equals the request id settles the call;
 * every other line is skipped. A terminal control endpoint authenticates the connection with its
 * 32-byte secret, which is written before the request. The correlation id is written last: no
 * command field can overwrite it.
 *
 * #15636: inside a tool call the request is bounded by what is left of the call's budget and closed by its abort signal
 * (call-deadline.ts), whatever bound its caller asked for; outside a call it keeps that bound. The signal closes a read's
 * connection at any point, a mutation's only until its handshake answered: past it the connection may carry the
 * attachment and the mutation, whose answers and release the call keeps until they arrive (#14634).
 */
export async function requestFrame(
  socketPath: string,
  command: Record<string, unknown>,
  connect: ThreadSocketConnect,
  options: RequestOptions,
): Promise<RpcFrame> {
  const reads =
    typeof command.type === "string" && (command.type.startsWith("get_") || command.type === "list_sessions")
  const caller = callSignal()
  const cut = new AbortController()
  const onAbort = () => cut.abort()
  if (caller?.aborted === true) cut.abort()
  else caller?.addEventListener("abort", onAbort, { once: true })
  const keepConnection = () => caller?.removeEventListener("abort", onAbort)
  try {
    return await withRpcSocket(
      socketPath,
      {
        connect,
        secret: options.secret,
        timeoutMs: commandWaitMs(options.timeoutMs ?? REQUEST_TIMEOUT_MS),
        ...(caller === undefined ? {} : { signal: cut.signal }),
        readCommand: command.type,
      },
      (request) => converseFrame(request, socketPath, command, options, reads, keepConnection),
    )
  } finally {
    keepConnection()
  }
}

async function converseFrame(
  request: RpcRequest,
  socketPath: string,
  command: Record<string, unknown>,
  options: RequestOptions,
  reads: boolean,
  keepConnection: () => void,
): Promise<RpcFrame> {
  const send = () => (reads ? request(command) : dispatchCall(() => request(command)))
  if (options.rpcHost !== true) {
    if (!reads) keepConnection()
    return await send()
  }
  const protocolRequest = command.type === "get_protocol_info" ? command : undefined
  const info =
    options.secret === undefined
      ? await authenticateRpcHost(request, socketPath, options.keyRoot, protocolRequest)
      : await request(protocolRequest ?? { type: "get_protocol_info", observe: true })
  if (command.type === "get_protocol_info") return info
  if (!reads) keepConnection()
  // An older host that refuses get_protocol_info advertises nothing: it gets today's unfenced request, as askHost does.
  const protocol = info.success === true && record(info.data) ? info.data : {}
  options.onProtocol?.(protocol)
  const capabilities = new Set(Array.isArray(protocol.capabilities) ? protocol.capabilities : [])
  return await fencedCommand(
    request,
    socketPath,
    command,
    capabilities,
    options.durableSessionId,
    async () => {
      const result = await send()
      if (command.type === "open_session" && result.success === true && options.openedName?.trim()) {
        const opened = dataRecord(result, "open_session")
        dataRecord(
          await request({ type: "set_session_name", sessionId: opened.sessionId, name: options.openedName }),
          "set_session_name",
        )
      }
      return result
    },
    { attached: options.attached === true },
  )
}
