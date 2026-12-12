import { authenticateRpcHost, withRpcSocket, type RpcObject } from "@oh-my-opencode/senpi-task/rpc-socket-client"
import { fencedCommand } from "../attachment-fence"
import { denied, guardedResume, ResumeStopped, untilStopped } from "./resume"
import {
  helloRefused,
  hostNotReady,
  hostStateOf,
  lifecycleOf,
  ResumeHostRefused,
  resumeConnectionFailure,
} from "./resume-host-refusal"
import type { ResumeAnswer } from "./resume-types"

type RecordData = Readonly<Record<string, unknown>>

/** The guarded resume of a session on a host of this device, over one authenticated connection. */
export async function resumeLocalSocket(
  socket: string,
  routing: string,
  durable: string,
  dial: Parameters<typeof withRpcSocket>[1]["connect"],
  secret: Uint8Array | undefined,
  keyRoot: () => string,
  stop?: AbortSignal,
): Promise<ResumeAnswer> {
  if (stop?.aborted) throw new ResumeStopped(false)
  try {
    return await resumeOverSocket(socket, routing, durable, dial, secret, keyRoot, stop)
  } catch (error) {
    // A host that refused the connection or one of the resume's requests answers as that host state (#15674).
    const answer = resumeConnectionFailure(durable, error)
    if (answer === undefined) throw error
    return answer
  }
}

function resumeOverSocket(
  socket: string,
  routing: string,
  durable: string,
  dial: Parameters<typeof withRpcSocket>[1]["connect"],
  secret: Uint8Array | undefined,
  keyRoot: () => string,
  stop: AbortSignal | undefined,
): Promise<ResumeAnswer> {
  return withRpcSocket(
    socket,
    { connect: dial, secret, timeoutMs: 10_000, readCommand: "resume_session" },
    async (request) => {
      const hello =
        secret === undefined
          ? await authenticateRpcHost(request, socket, keyRoot)
          : await request({ type: "get_protocol_info", observe: true })
      // A refused hello carries no capabilities: it is the host's refusal, never proof of an old engine (#15674).
      if (hello.success !== true) return helloRefused(durable, hello)
      const info = hello.data && typeof hello.data === "object" ? (hello.data as RpcObject) : {}
      // A stopping or stalled host's supervisor answers the hello itself, with the capabilities it last saw (or none).
      const lifecycle = lifecycleOf(info)
      if (lifecycle !== undefined) return hostNotReady(durable, lifecycle)
      if (!Array.isArray(info.capabilities) || !info.capabilities.includes("attach_session"))
        return denied(durable, "unsupported")
      return guardedResume(durable, info, (command) =>
        untilStopped(stop, async () => {
          const frame = { ...command, sessionId: routing }
          const reply = await fencedCommand(
            request,
            socket,
            frame,
            new Set(info.capabilities as unknown[]),
            durable,
            () => request(frame),
            { attached: true },
          )
          const state = hostStateOf(reply)
          if (state !== undefined) throw new ResumeHostRefused(state)
          if (reply.success !== true || !reply.data || typeof reply.data !== "object")
            throw new Error("thread RPC request refused")
          return reply.data as RecordData
        }),
      )
    },
  )
}
