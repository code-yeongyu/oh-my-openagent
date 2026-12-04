import { randomBytes } from "node:crypto"
import { type FSWatcher, mkdirSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs"
import { join } from "node:path"
import { processAlive } from "../background-setup.ts"
import {
  type ApplicationTopicMessage,
  applicationTopicInboxPath,
  inboxSize,
  isApplicationTopic,
  readApplicationTopicInbox,
} from "./inbox.ts"

// #16192: one consumer per (state dir, topic). The registration is an exclusive file beside the service's state, naming
// a minted id and the holder's pid; a file whose pid is gone is taken over, and stop removes the file only while it still
// names this registration's id. Delivery reads the service-owned inbox on every directory change, plus a slow re-read
// for file systems whose change events are unreliable, so macOS, Linux and Windows behave the same.

const REREAD_MS = 1_000

export type ApplicationTopicRegistration = {
  readonly topic: string
  readonly registrationPath: string
  /** Adds a listener for messages delivered from now on; returns its removal. */
  readonly onMessage: (listener: (message: ApplicationTopicMessage) => void) => () => void
  /** The seq of the last message delivered (the caller's resume point), or the afterSeq it registered with. */
  readonly lastSeq: () => number
  readonly stop: () => Promise<void>
}

export type RegisterApplicationTopicResult =
  | { readonly kind: "registered"; readonly registration: ApplicationTopicRegistration }
  | { readonly kind: "refused"; readonly code: "invalid_topic" | "already_registered"; readonly reason: string }

export type RegisterApplicationTopicOptions = {
  readonly stateDir: string
  readonly topic: string
  /** Messages with seq at or below this were already taken by the caller. */
  readonly afterSeq: number
  readonly onMessage: (message: ApplicationTopicMessage) => void
  /** Called for a complete inbox line that is not a message; it is skipped. */
  readonly onMalformed?: (line: string, reason: string) => void
}

export const applicationTopicRegistrationPath = (stateDir: string, topic: string): string =>
  join(stateDir, "machine", "topic-registrations", `${topic}.json`)

function holderOf(path: string): { readonly id: string; readonly pid: number } | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"))
    if (typeof parsed !== "object" || parsed === null) return undefined
    const id = Reflect.get(parsed, "id")
    const pid = Reflect.get(parsed, "pid")
    return typeof id === "string" && typeof pid === "number" ? { id, pid } : undefined
  } catch {
    return undefined
  }
}

function claim(path: string, id: string): boolean {
  const record = JSON.stringify({ id, pid: process.pid })
  try {
    writeFileSync(path, record, { flag: "wx", mode: 0o600 })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
  const holder = holderOf(path)
  if (holder !== undefined && processAlive(holder.pid)) return false
  rmSync(path, { force: true })
  try {
    writeFileSync(path, record, { flag: "wx", mode: 0o600 })
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
}

export function registerApplicationTopic(options: RegisterApplicationTopicOptions): RegisterApplicationTopicResult {
  const { stateDir, topic } = options
  if (!isApplicationTopic(topic))
    return {
      kind: "refused",
      code: "invalid_topic",
      reason: `the device service refuses the topic name ${JSON.stringify(topic)}`,
    }
  const registrationPath = applicationTopicRegistrationPath(stateDir, topic)
  mkdirSync(join(stateDir, "machine", "topic-registrations"), { recursive: true, mode: 0o700 })
  const id = randomBytes(16).toString("base64url")
  if (!claim(registrationPath, id))
    return { kind: "refused", code: "already_registered", reason: `another live consumer holds the topic ${topic}` }

  const inboxPath = applicationTopicInboxPath(stateDir, topic)
  const inboxDir = join(stateDir, "machine", "inbox")
  mkdirSync(inboxDir, { recursive: true, mode: 0o700 })
  const listeners = new Set<(message: ApplicationTopicMessage) => void>([options.onMessage])
  let lastSeq = options.afterSeq
  let offset = 0
  let stopped = false
  const pump = (): void => {
    if (stopped) return
    const size = inboxSize(inboxPath)
    if (size !== undefined && size < offset) offset = 0
    const read = readApplicationTopicInbox(inboxPath, offset)
    offset = read.nextOffset
    for (const bad of read.malformed) options.onMalformed?.(bad.line, bad.reason)
    for (const message of read.messages) {
      if (stopped || message.seq <= lastSeq) continue
      lastSeq = message.seq
      for (const listener of [...listeners]) listener(message)
    }
  }
  const watcher: FSWatcher = watch(inboxDir, () => pump())
  watcher.on("error", () => {})
  const reread = setInterval(pump, REREAD_MS)
  reread.unref?.()
  queueMicrotask(pump)

  return {
    kind: "registered",
    registration: {
      topic,
      registrationPath,
      onMessage: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      lastSeq: () => lastSeq,
      stop: async () => {
        if (stopped) return
        stopped = true
        watcher.close()
        clearInterval(reread)
        listeners.clear()
        if (holderOf(registrationPath)?.id === id) rmSync(registrationPath, { force: true })
      },
    },
  }
}
