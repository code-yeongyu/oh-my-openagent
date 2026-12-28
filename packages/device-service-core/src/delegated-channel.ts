import { createHash } from "node:crypto"

import type { CommandBlobRef, JsonObject, LocalEvent } from "./local-api/protocol.ts"
import type { CommandLocated } from "./local-api/protocol-delegated.ts"

// One device's delegated command channel on this local API connection (decision 0018, docs/local-api.md "Delegated
// commands"): the engine's reply to each delegated command, and the frames the engine writes unasked on that
// connection. A body too large for one line arrives as a blob of its UTF-8 JSON and is checked against its declared
// length and sha256 before it is read. The attach feeds it from its own event listener, so an attach still holds
// exactly one subscription on the connection.
export type DelegatedChannel = {
  /** The engine's reply to a delegated command; it arrives before the command's final state. */
  readonly takeReply: (commandId: string) => JsonObject | undefined
  /** The session an endpoint open made, when its reply named it (decision 0018 amendment 2026-11-06, `located`). */
  readonly takeLocated: (commandId: string) => CommandLocated | undefined
  /** Drops what a command that gave up waiting left here, and its reply should one still arrive. */
  readonly forget: (commandId: string) => void
  /**
   * Frames that arrived while nothing listened (before the TUI subscribed, or in a reconnect gap) are held, at most
   * HELD_FRAMES_MAX of them, and replayed in order to the next listener before it sees any later frame (#12356).
   */
  readonly onFrame: (listener: (frame: JsonObject) => void) => () => void
  /**
   * A reply or frame that could not be read, or the channel closing; the reason is the service's or the check's. A
   * frame dropped because the hold was full is reported here, to the listeners present then, or else to the next one.
   */
  readonly onLoss: (listener: (reason: string) => void) => () => void
  readonly accept: (event: LocalEvent) => void
  readonly stop: () => void
}

type Blob = { readonly ref: CommandBlobRef; readonly parts: Buffer[]; received: number }

const HELD_FRAMES_MAX = 64
const FORGOTTEN_MAX = 1_024
const BLOBS_MAX = 64
const evict = <K>(c: Map<K, unknown> | Set<K>, max: number): boolean => {
  if (c.size < max) return false
  for (const k of c.keys()) {
    c.delete(k)
    return true
  }
  return false
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

export function followDelegatedChannel(device: string): DelegatedChannel {
  const replies = new Map<string, JsonObject>()
  const locateds = new Map<string, CommandLocated>()
  // Commands that stopped waiting (request_timeout): a reply that arrives after that has no reader.
  const forgotten = new Set<string>()
  const frames = new Set<(frame: JsonObject) => void>()
  const losses = new Set<(reason: string) => void>()
  const blobs = new Map<string, Blob>()
  const held: JsonObject[] = []
  let unheardDrops = 0
  // Bumped by stop(), so a replay that a listener's own stop() interrupted neither shifts the hold nor registers it.
  let generation = 0
  const lost = (reason: string): void => {
    for (const listener of [...losses]) listener(reason)
  }
  const frameArrived = (frame: JsonObject): void => {
    if (frames.size > 0) {
      for (const listener of [...frames]) listener(frame)
      return
    }
    if (held.length < HELD_FRAMES_MAX) {
      held.push(frame)
      return
    }
    // A frame can carry an engine-initiated request that waits for an answer, so a drop is never silent.
    if (losses.size === 0) unheardDrops += 1
    else lost(`a frame arrived while nothing listened and ${HELD_FRAMES_MAX} were already held`)
  }
  const body = (value: unknown): void => {
    if (!isObject(value)) return lost("a command event that is not an object")
    const frame = value["frame"]
    if (isObject(frame)) return frameArrived(frame)
    const commandId = value["command_id"]
    const response = value["response"]
    if (typeof commandId !== "string" || !isObject(response))
      return lost("a command event with neither a frame nor a reply")
    if (forgotten.delete(commandId)) return
    replies.set(commandId, response)
    // A reply too large for one line carries `located` inside its blob, which the event validator never saw: only a
    // pair that names this device's session is kept, and anything else leaves the caller to locate as before.
    const located = value["located"]
    if (
      isObject(located) &&
      typeof located["key"] === "string" &&
      located["key"].length > 0 &&
      located["session"] === `${device}.${located["key"]}`
    )
      locateds.set(commandId, { key: located["key"], session: located["session"] })
  }
  const accept = (event: LocalEvent): void => {
    switch (event.kind) {
      case "session.command_event":
        if (event.device !== device) return
        if ("blob" in event) {
          if (!blobs.has(event.blob.id) && evict(blobs, BLOBS_MAX)) lost(`command blob dropped (${BLOBS_MAX} held)`)
          blobs.set(event.blob.id, { ref: event.blob, parts: [], received: 0 })
        } else body(event)
        return
      case "session.command_blob_chunk": {
        const blob = blobs.get(event.id)
        if (blob === undefined) return
        const bytes = Buffer.from(event.b, "base64")
        if (event.off !== blob.received || blob.received + bytes.length > blob.ref.bytes) {
          blobs.delete(event.id)
          return lost("a command event blob arrived out of order or over its length")
        }
        blob.parts.push(bytes)
        blob.received += bytes.length
        return
      }
      case "session.command_blob_done": {
        const blob = blobs.get(event.id)
        if (blob === undefined) return
        blobs.delete(event.id)
        const bytes = Buffer.concat(blob.parts)
        if (bytes.length !== blob.ref.bytes || createHash("sha256").update(bytes).digest("hex") !== blob.ref.sha256)
          return lost("a command event blob failed its length or sha256 check")
        let parsed: unknown
        try {
          parsed = JSON.parse(bytes.toString("utf8"))
        } catch {
          return lost("a command event blob is not JSON")
        }
        return body(parsed)
      }
      case "session.channel_closed":
        if (event.device !== device) return
        blobs.clear()
        forgotten.clear()
        return lost(`the delegated channel closed (${event.reason})`)
      default:
        return
    }
  }
  return {
    takeReply: (commandId) => {
      const reply = replies.get(commandId)
      replies.delete(commandId)
      return reply
    },
    takeLocated: (commandId) => {
      const located = locateds.get(commandId)
      locateds.delete(commandId)
      return located
    },
    forget: (commandId) => {
      if (!replies.delete(commandId)) {
        if (!forgotten.has(commandId)) evict(forgotten, FORGOTTEN_MAX)
        forgotten.add(commandId)
      }
      locateds.delete(commandId)
    },
    onFrame: (listener) => {
      // A held frame leaves the hold only once delivered: a listener that throws leaves the rest held for the next one,
      // and a frame accepted during the replay is held (no listener yet) and replayed here in order.
      const subscribed = generation
      for (let frame = held[0]; frame !== undefined; frame = held[0]) {
        listener(frame)
        if (generation !== subscribed) return () => false
        held.shift()
      }
      frames.add(listener)
      return () => frames.delete(listener)
    },
    onLoss: (listener) => {
      if (unheardDrops > 0) {
        listener(`${unheardDrops} frame(s) arrived while nothing listened and ${HELD_FRAMES_MAX} were already held`)
        unheardDrops = 0
      }
      losses.add(listener)
      return () => losses.delete(listener)
    },
    accept,
    stop: () => {
      generation += 1
      frames.clear()
      losses.clear()
      blobs.clear()
      replies.clear()
      forgotten.clear()
      held.length = 0
      unheardDrops = 0
      locateds.clear()
    },
  }
}
