import type { Duplex } from "node:stream"
import { DesktopSyncRefused } from "./desktopSyncProtocol"
import { readFrames, writeFrame } from "./framing"
import { type BootstrapTimer, MEMORY_SYNC_BOOTSTRAP_MS, systemBootstrapTimer } from "./hostSelection"
import {
  desktopSyncChild,
  desktopSyncEvent,
  desktopSyncReply,
  desktopSyncRequest,
  DesktopSyncUnavailable,
  type DesktopSyncEvent,
  type DesktopSyncRequest,
} from "./protocol"

export type { DesktopSyncEvent, DesktopSyncRequest } from "./protocol"

export interface DesktopSyncChannel {
  readonly signal: AbortSignal
  request(request: DesktopSyncRequest): Promise<unknown>
  onEvent(listener: (event: DesktopSyncEvent) => void): () => void
  close(): void
}

export type DesktopSyncAttachment =
  | { readonly kind: "connected"; readonly channel: DesktopSyncChannel }
  | { readonly kind: "unavailable"; readonly reason: "private_channel_unavailable" }

/** The process-warning code a throwing event listener is reported under. */
export const LISTENER_FAILED = "OMO_MEMORY_SYNC_LISTENER_FAILED"

/**
 * A listener that throws is a bug in that listener, not a broken channel (#11797): the channel stays up and the other
 * listeners still run. The failure is reported as a process warning naming the error's class only, since a message
 * thrown by account code can carry memory content.
 */
function deliver(listener: (event: DesktopSyncEvent) => void, event: DesktopSyncEvent): void {
  try {
    listener(event)
  } catch (error) {
    const name = error instanceof Error ? error.constructor.name : typeof error
    process.emitWarning(`a memory sync desktop event listener threw (${name})`, { code: LISTENER_FAILED })
  }
}

/**
 * Registration owns the supplied stream. No endpoint lookup or alternate account source exists here.
 * On every platform the stream is the one senpi's takeInheritedPrivateChannel hands over; on win32 senpi
 * builds it over two one-way pipes and clears their inherit flag first, so nothing here is platform-specific.
 */
export async function attachDesktopSyncChannel(
  stream: Duplex | undefined,
  timer: BootstrapTimer = systemBootstrapTimer,
): Promise<DesktopSyncAttachment> {
  if (stream === undefined) return { kind: "unavailable", reason: "private_channel_unavailable" }
  const lifetime = new AbortController()
  const waiting = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>()
  const listeners = new Set<(event: DesktopSyncEvent) => void>()
  let nextId = 0
  let child: string | undefined
  const close = () => {
    if (lifetime.signal.aborted) return
    lifetime.abort()
    stream.destroy()
    for (const pending of waiting.values()) pending.reject(new DesktopSyncUnavailable())
    waiting.clear()
    listeners.clear()
  }
  readFrames(
    stream,
    (packet) => {
      if (typeof packet === "object" && packet !== null && "event" in packet) {
        const event = desktopSyncEvent.parse(packet)
        if (child === undefined || event.child !== child) throw new DesktopSyncUnavailable()
        // `retired` ends main's current account, not the channel: the account source ends that account and the
        // next resolve opens main's next one (#13325). Only a closed stream ends the channel.
        for (const listener of listeners) deliver(listener, event)
        return
      }
      const reply = desktopSyncReply.parse(packet)
      const pending = waiting.get(reply.id)
      if (pending === undefined) throw new DesktopSyncUnavailable()
      waiting.delete(reply.id)
      // A refusal is main's answer (signed out, or a handle it no longer knows), not a broken channel: the same
      // DesktopSyncRefused a session Worker's port gives, which the account source reads as signed out.
      if (reply.ok) pending.resolve(reply.value)
      else pending.reject(new DesktopSyncRefused())
    },
    close,
  )
  // Not async: the authority's admission callback must enclose the immediate write.
  const request = (packet: Readonly<Record<string, unknown>>): Promise<unknown> => {
    if (lifetime.signal.aborted || waiting.size >= 64 || nextId >= 0x7fffffff)
      return Promise.reject(new DesktopSyncUnavailable())
    const id = ++nextId
    const pending = Promise.withResolvers<unknown>()
    waiting.set(id, pending)
    try {
      writeFrame(stream, { id, ...packet })
    } catch {
      close()
    }
    return pending.promise
  }
  const cancel = timer.after(MEMORY_SYNC_BOOTSTRAP_MS, close, { unref: true })
  try {
    child = desktopSyncChild.parse(await request({ op: "bootstrap" })).child
    if (lifetime.signal.aborted) throw new DesktopSyncUnavailable()
    return {
      kind: "connected",
      channel: {
        signal: lifetime.signal,
        close,
        onEvent(listener) {
          if (!lifetime.signal.aborted) listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
        request(packet) {
          const parsed = desktopSyncRequest.safeParse(packet)
          if (!parsed.success) return Promise.reject(new DesktopSyncUnavailable())
          return request({ op: "request", capability: child, request: parsed.data })
        },
      },
    }
  } catch {
    close()
    return { kind: "unavailable", reason: "private_channel_unavailable" }
  } finally {
    cancel()
  }
}
