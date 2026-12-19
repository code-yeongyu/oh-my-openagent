import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs"
import { join } from "node:path"
import type { JsonValue } from "../local-api/protocol.ts"

// #16192: an application topic is the device service's own mesh.message inbox. The service appends one JSON line per
// accepted message to <stateDir>/machine/inbox/<topic>.jsonl, {seq, topic, atMs, principal, body}, seq counting from 1.

/** The service's topic rule: a name it refuses never reaches a path. */
const TOPIC_RULE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

export const isApplicationTopic = (topic: string): boolean => TOPIC_RULE.test(topic)

export const applicationTopicInboxPath = (stateDir: string, topic: string): string =>
  join(stateDir, "machine", "inbox", `${topic}.jsonl`)

export type ApplicationTopicMessage = {
  readonly seq: number
  readonly topic: string
  readonly atMs: number
  /** Who sent it, as the service recorded it (a remote device, or this device's own local client). */
  readonly principal: JsonValue
  readonly body: JsonValue
}

export type ApplicationTopicInboxRead = {
  readonly messages: readonly ApplicationTopicMessage[]
  readonly malformed: readonly { readonly line: string; readonly reason: string }[]
  /** The byte offset after the last complete line; a partly written line is read again next time. */
  readonly nextOffset: number
}

const isRecord = (value: JsonValue): value is { readonly [key: string]: JsonValue } =>
  typeof value === "object" && value !== null && !Array.isArray(value)

function messageOf(line: string): ApplicationTopicMessage | string {
  let parsed: JsonValue
  try {
    parsed = JSON.parse(line)
  } catch {
    return "not JSON"
  }
  if (!isRecord(parsed)) return "not an object"
  const { seq, topic, atMs, principal, body } = parsed
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) return "seq is not a positive integer"
  if (typeof topic !== "string") return "topic is not a string"
  if (typeof atMs !== "number") return "atMs is not a number"
  if (principal === undefined || body === undefined) return "principal or body is missing"
  return { seq, topic, atMs, principal, body }
}

function bytesFrom(path: string, offset: number): Buffer | undefined {
  let fd: number
  try {
    fd = openSync(path, "r")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
  try {
    const size = fstatSync(fd).size
    if (size <= offset) return undefined
    const buffer = Buffer.alloc(size - offset)
    let read = 0
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, offset + read)
      if (n === 0) break
      read += n
    }
    return buffer.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

/** Reads the complete lines after `offset`, in file (and so seq) order. A missing inbox reads as empty. */
export function readApplicationTopicInbox(path: string, offset: number): ApplicationTopicInboxRead {
  const bytes = bytesFrom(path, offset)
  const end = bytes === undefined ? -1 : bytes.lastIndexOf(0x0a)
  if (bytes === undefined || end < 0) return { messages: [], malformed: [], nextOffset: offset }
  const messages: ApplicationTopicMessage[] = []
  const malformed: { line: string; reason: string }[] = []
  for (const line of bytes.subarray(0, end).toString("utf8").split("\n")) {
    const text = line.endsWith("\r") ? line.slice(0, -1) : line
    if (text.length === 0) continue
    const message = messageOf(text)
    if (typeof message === "string") malformed.push({ line: text, reason: message })
    else messages.push(message)
  }
  return { messages, malformed, nextOffset: offset + end + 1 }
}

export type InboxStat = {
  readonly size: number
  readonly ino: bigint
  readonly dev: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
}

/** The inbox's metadata, so a consumer detects truncation, atomic replacement, and unchanged ticks with one stat. */
export function inboxStat(path: string): InboxStat | undefined {
  try {
    const stat = statSync(path, { bigint: true })
    return {
      size: Number(stat.size),
      ino: stat.ino,
      dev: stat.dev,
      mtimeNs: stat.mtimeNs,
      ctimeNs: stat.ctimeNs,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}
