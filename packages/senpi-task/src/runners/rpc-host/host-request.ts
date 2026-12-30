import { resolveAgentHome } from "../../agent-home"
import {
  authenticateRpcHost,
  authRequiredError,
  resolveRpcSocketTransport,
  RpcIdentityError,
  withRpcSocket,
} from "./socket-client"

export type HostReply = Readonly<Record<string, unknown>>

export type HostReplyWithIdentity = {
  readonly reply: HostReply
  /** The serving daemon's instanceId reported on this SAME socket connection before the request. */
  readonly instanceId?: string
}

function extractInstanceId(info: HostReply | undefined): string | undefined {
  if (!isRecord(info) || info.success !== true) return undefined
  const data = isRecord(info.data) ? info.data : undefined
  return typeof data?.instanceId === "string" && data.instanceId.length > 0 ? data.instanceId : undefined
}

/**
 * One short-lived connection carrying both the authenticated protocol identity and one command so
 * callers that need both (e.g. same-generation session absence proof, #17632) read them atomically
 * from the exact same daemon connection without a generation-handoff race in between.
 */
async function askHostRaw(
  socket: string,
  request: HostReply,
  timeoutMs: number,
  options: { readonly keyRoot?: string; readonly agentDir?: string; readonly readIdentity?: boolean } = {},
): Promise<HostReplyWithIdentity | undefined> {
  const transport = await resolveRpcSocketTransport(socket)
  if (transport === undefined) return undefined
  const agentDir = options.agentDir ?? resolveAgentHome({ env: process.env })
  const keyRoot = options.keyRoot ?? (process.env.SENPI_RPC_KEY_ROOT?.trim() || agentDir)
  try {
    return await withRpcSocket(transport.address, { timeoutMs, secret: transport.secret }, async (send) => {
      let info: HostReply | undefined
      if (process.platform !== "win32") {
        info = await authenticateRpcHost(
          send,
          socket,
          keyRoot,
          request.type === "get_protocol_info" ? request : undefined,
        )
        if (request.type === "get_protocol_info") {
          const instanceId = extractInstanceId(info)
          return { reply: info, ...(instanceId === undefined ? {} : { instanceId }) }
        }
      } else if (options.readIdentity === true && request.type !== "get_protocol_info") {
        info = await send({ type: "get_protocol_info", observe: true })
      }
      const reply = await send(request)
      if (reply.success === false && (reply.errorCode ?? reply.error) === "auth_required")
        throw authRequiredError(socket)
      const instanceId = extractInstanceId(info ?? (request.type === "get_protocol_info" ? reply : undefined))
      return { reply, ...(instanceId === undefined ? {} : { instanceId }) }
    })
  } catch (error) {
    if (error instanceof RpcIdentityError) throw error
    return undefined
  }
}

export async function askHostWithIdentity(
  socket: string,
  request: HostReply,
  timeoutMs: number,
  options: { readonly keyRoot?: string; readonly agentDir?: string } = {},
): Promise<HostReplyWithIdentity | undefined> {
  return askHostRaw(socket, request, timeoutMs, { ...options, readIdentity: true })
}

/**
 * One short-lived connection, one command, the reply carrying its id - success or refusal. A daemon
 * broadcasts lifecycle records to every connection, so the first line is not necessarily the answer.
 * Undefined when the host could not be reached or did not answer within `timeoutMs`. The daemon
 * runner uses the logical socket path directly on POSIX and its authenticated named-pipe transport
 * on Windows.
 */
export async function askHost(
  socket: string,
  request: HostReply,
  timeoutMs: number,
  options: { readonly keyRoot?: string; readonly agentDir?: string } = {},
): Promise<HostReply | undefined> {
  return (await askHostRaw(socket, request, timeoutMs, options))?.reply
}

export function isRecord(value: unknown): value is HostReply {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
