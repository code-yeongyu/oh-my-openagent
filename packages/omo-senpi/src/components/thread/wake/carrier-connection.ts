import { randomUUID } from "node:crypto"
import { createConnection, type Socket } from "node:net"
import { StringDecoder } from "node:string_decoder"

import {
  authenticateRpcHost,
  resolveRpcSocketTransport,
  type RpcObject,
} from "@oh-my-opencode/senpi-task/rpc-socket-client"

const REQUEST_TIMEOUT_MS = 30_000
const MAX_LINE_BYTES = 16 * 1024 * 1024

/** One kept connection to the engine host: the carrier's own attachment to a woken session lives on it (A3.1.3). */
export type CarrierHostConnection = {
  readonly request: (frame: Record<string, unknown>) => Promise<RpcObject>
  /** Every line that answers no request (`session_lifecycle`, broadcasts). */
  readonly onEvent: (listener: (frame: RpcObject) => void) => () => void
  readonly closed: Promise<void>
  readonly close: () => void
}

export async function connectCarrierHost(options: {
  readonly socket: string
  readonly keyRoot: () => string
  /** The connection never keeps the engine process alive: a woken session is retained on its host. */
  readonly background?: boolean
  readonly connect?: (address: string) => Socket
  readonly connectTimeoutMs?: number
  readonly requestTimeoutMs?: number
  readonly maxLineBytes?: number
}): Promise<CarrierHostConnection> {
  const transport = await resolveRpcSocketTransport(options.socket)
  if (transport === undefined) throw new Error(`device_unavailable:${options.socket}`)
  const connectTimeoutMs = options.connectTimeoutMs ?? REQUEST_TIMEOUT_MS
  const requestTimeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS
  const maxLineBytes = options.maxLineBytes ?? MAX_LINE_BYTES
  const socket: Socket = (options.connect ?? createConnection)(transport.address)
  const decoder = new StringDecoder("utf8")
  const pending = new Map<string, { resolve: (frame: RpcObject) => void; reject: (error: Error) => void }>()
  const listeners = new Set<(frame: RpcObject) => void>()
  let buffer = ""
  let failure: Error | undefined
  let markClosed: () => void = () => undefined
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve
  })
  const fail = (error: Error): void => {
    failure ??= error
    for (const entry of pending.values()) entry.reject(failure)
    pending.clear()
    listeners.clear()
    markClosed()
  }
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      socket.off("connect", onConnect)
      socket.off("error", onError)
    }
    const onConnect = () => {
      cleanup()
      resolve()
    }
    const onError = (error: Error) => {
      cleanup()
      socket.destroy()
      reject(error)
    }
    const timer = setTimeout(() => {
      cleanup()
      socket.destroy()
      reject(new Error("the engine host did not accept the carrier's connection in time"))
    }, connectTimeoutMs)
    timer.unref?.()
    socket.once("connect", onConnect)
    socket.once("error", onError)
  })
  if (options.background === true) socket.unref()
  socket.on("error", (error) => fail(error))
  socket.on("close", () => fail(new Error("the engine host closed the carrier's connection")))
  socket.on("data", (chunk: Buffer) => {
    if (failure !== undefined) return
    buffer += decoder.write(chunk)
    for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
      if (newline > maxLineBytes) {
        fail(new Error(`the engine host sent a frame exceeding ${maxLineBytes} bytes`))
        socket.destroy()
        return
      }
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line.trim().length === 0) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch (error) {
        fail(
          new Error(
            `the engine host sent malformed JSON on the carrier's connection: ${error instanceof Error ? error.message : String(error)}`,
          ),
        )
        socket.destroy()
        return
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        fail(new Error("the engine host sent a non-object frame on the carrier's connection"))
        socket.destroy()
        return
      }
      const frame = parsed as RpcObject
      const waiting = typeof frame.id === "string" && frame.type === "response" ? pending.get(frame.id) : undefined
      if (waiting !== undefined && typeof frame.id === "string") {
        pending.delete(frame.id)
        waiting.resolve(frame)
      } else {
        for (const listener of [...listeners]) {
          try {
            listener(frame)
          } catch {
            // Isolate listener failures so subsequent frames (including RPC responses) in this chunk are still delivered.
          }
        }
      }
    }
    if (buffer.length > maxLineBytes) {
      fail(new Error(`the engine host sent an unterminated frame exceeding ${maxLineBytes} bytes`))
      socket.destroy()
    }
  })
  if (transport.secret !== undefined) socket.write(transport.secret)

  const request = (frame: Record<string, unknown>): Promise<RpcObject> => {
    if (failure !== undefined) return Promise.reject(failure)
    const id = randomUUID()
    return new Promise<RpcObject>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`the engine host did not answer ${String(frame.type)} in time`))
      }, requestTimeoutMs)
      timer.unref?.()
      pending.set(id, {
        resolve: (reply) => {
          clearTimeout(timer)
          resolve(reply)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })
      socket.write(`${JSON.stringify({ ...frame, id })}\n`)
    })
  }

  try {
    await authenticateRpcHost(request, options.socket, options.keyRoot)
  } catch (error) {
    fail(error instanceof Error ? error : new Error(String(error)))
    socket.destroy()
    throw error
  }
  return {
    request,
    onEvent: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    closed,
    close: () => {
      fail(new Error("the carrier closed its connection to the engine host"))
      socket.destroy()
    },
  }
}
