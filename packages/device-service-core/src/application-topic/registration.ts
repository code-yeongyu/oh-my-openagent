import { type FSWatcher, mkdirSync, watch } from "node:fs"
import { join } from "node:path"
import {
  type ApplicationTopicMessage,
  applicationTopicInboxPath,
  type InboxStat,
  inboxStat,
  isApplicationTopic,
  readApplicationTopicInbox,
} from "./inbox.ts"

// Each reader follows the service-owned inbox from its own afterSeq. The periodic re-read covers
// file systems whose directory change notifications are unreliable.

const REREAD_MS = 1_000

export type ApplicationTopicRegistration = {
  readonly topic: string
  /** Adds a listener for messages delivered from now on; returns its removal. */
  readonly onMessage: (listener: (message: ApplicationTopicMessage) => void) => () => void
  /** The seq of the last message delivered (the caller's resume point), or the afterSeq it registered with. */
  readonly lastSeq: () => number
  readonly stop: () => Promise<void>
}

export type RegisterApplicationTopicResult =
  | { readonly kind: "registered"; readonly registration: ApplicationTopicRegistration }
  | { readonly kind: "refused"; readonly code: "invalid_topic"; readonly reason: string }

export type RegisterApplicationTopicOptions = {
  readonly stateDir: string
  readonly topic: string
  /** Messages with seq at or below this were already taken by the caller. */
  readonly afterSeq: number
  readonly onMessage: (message: ApplicationTopicMessage) => void
  /** Called for a complete inbox line that is not a message; it is skipped. */
  readonly onMalformed?: (line: string, reason: string) => void
}

export function registerApplicationTopic(options: RegisterApplicationTopicOptions): RegisterApplicationTopicResult {
  const { stateDir, topic } = options
  if (!isApplicationTopic(topic))
    return {
      kind: "refused",
      code: "invalid_topic",
      reason: `the device service refuses the topic name ${JSON.stringify(topic)}`,
    }
  const inboxPath = applicationTopicInboxPath(stateDir, topic)
  const inboxDir = join(stateDir, "machine", "inbox")
  const targetFile = `${topic}.jsonl`
  mkdirSync(inboxDir, { recursive: true, mode: 0o700 })
  const listeners = new Set<(message: ApplicationTopicMessage) => void>([options.onMessage])
  let lastSeq = options.afterSeq
  let offset = 0
  let lastStat: InboxStat | undefined
  let stopped = false
  const pump = (): void => {
    if (stopped) return
    const stat = inboxStat(inboxPath)
    if (stat === undefined) {
      offset = 0
      lastStat = undefined
      return
    }
    const rotated =
      stat.size < offset ||
      (lastStat !== undefined &&
        stat.ino !== 0n &&
        lastStat.ino !== 0n &&
        (stat.ino !== lastStat.ino || stat.dev !== lastStat.dev))
    if (rotated) offset = 0
    else if (
      lastStat !== undefined &&
      stat.size === lastStat.size &&
      stat.mtimeNs === lastStat.mtimeNs &&
      stat.ctimeNs === lastStat.ctimeNs &&
      stat.ino === lastStat.ino &&
      stat.dev === lastStat.dev
    ) {
      return
    }
    const read = readApplicationTopicInbox(inboxPath, offset)
    offset = read.nextOffset
    lastStat = stat
    for (const bad of read.malformed) {
      if (stopped) return
      options.onMalformed?.(bad.line, bad.reason)
    }
    for (const message of read.messages) {
      if (stopped || message.seq <= lastSeq) continue
      lastSeq = message.seq
      for (const listener of [...listeners]) {
        if (stopped) return
        listener(message)
      }
    }
  }
  const watcher: FSWatcher = watch(inboxDir, (_event, filename) => {
    if (filename != null && String(filename) !== targetFile) return
    pump()
  })
  watcher.on("error", () => {})
  const reread = setInterval(pump, REREAD_MS)
  reread.unref?.()
  queueMicrotask(pump)

  return {
    kind: "registered",
    registration: {
      topic,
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
      },
    },
  }
}
