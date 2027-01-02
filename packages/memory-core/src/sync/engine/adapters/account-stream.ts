import { createHash } from "node:crypto"
import { join } from "node:path"
import { mkdir, watch } from "../../../fs/resilient"
import { acquireLock, LockContentionError, releaseLock } from "../../../locks/acquire"
import { createLockRecord } from "../../../locks/lock-record"
import { readJson, writeJson } from "../atomic"
import type { StreamHandlers } from "../ports"
import { streamLoop, type EventStreamOptions } from "./http-event-stream"

export interface StreamScope {
  readonly pinDir: string
  readonly account: string
  readonly device: string
}

// Only hints cross processes. A snapshot retains both kinds of wake across coalesced
// watch events. The lock nonce fences off a previous holder's last snapshot.
interface Notice {
  owner: string
  up: boolean
  head: number
  revision: number
}

const groups = new Map<string, AccountStream>()

export function subscribeAccount(scope: StreamScope, stream: EventStreamOptions, handlers: StreamHandlers) {
  const key = createHash("sha256")
    .update(JSON.stringify([stream.url, scope.account, scope.device]))
    .digest("hex")
  const dir = join(scope.pinDir, "streams", key)
  const group = groups.get(dir) ?? new AccountStream(dir)
  groups.set(dir, group)
  return group.add(handlers, stream)
}

class AccountStream {
  private readonly members = new Map<StreamHandlers, EventStreamOptions>()
  private readonly abort = new AbortController()
  private last: Notice | undefined
  private interrupted = false
  private checking = false
  private pending = false
  private timer?: ReturnType<typeof setInterval>
  private watcher?: ReturnType<typeof watch>
  private release?: () => Promise<void>
  private writes = Promise.resolve()

  constructor(private readonly dir: string) {}

  add(handlers: StreamHandlers, stream: EventStreamOptions) {
    this.members.set(handlers, stream)
    if (this.members.size === 1) {
      this.timer = setInterval(() => this.check(), 2_000)
      this.timer.unref()
      this.check()
    } else if (this.last) handlers.onConnected(this.last.up)
    return () => {
      if (!this.members.delete(handlers) || this.members.size) return
      if (groups.get(this.dir) === this) groups.delete(this.dir)
      clearInterval(this.timer)
      this.watcher?.close()
      this.abort.abort()
      void this.writes
        .then(() => this.release?.())
        .catch((error) => console.warn("sync stream lock release failed", error.code))
    }
  }

  private deliver(next: Notice, cause?: string) {
    const previous = this.last
    // Startup already pulls. Only a gap, a holder change or an actual state
    // notice needs another pull, including when watch events were coalesced.
    const changed = previous?.owner === next.owner ? previous.revision !== next.revision : next.revision > 0
    const catchUp = this.interrupted || (previous !== undefined && previous.owner !== next.owner)
    this.interrupted = false
    this.last = next
    for (const member of this.members.keys()) {
      if (previous?.owner !== next.owner || previous.up !== next.up || !next.up) member.onConnected(next.up, cause)
      if (next.head > 0 && (previous?.owner !== next.owner || previous.head !== next.head)) member.onAdvanced(next.head)
      if (changed || catchUp) member.onStateChanged()
    }
  }

  // A watch gives prompt delivery. The timer also detects SIGKILL (no file event)
  // and recovers from missed notifications or a filesystem without watches.
  private check() {
    if (this.release || this.abort.signal.aborted) return
    if (this.checking) {
      this.pending = true
      return
    }
    this.checking = true
    void this.elect()
      .catch(() => {
        this.interrupted = true
        this.last = undefined
        for (const member of this.members.keys()) member.onConnected(false, "stream coordination unavailable")
      })
      .finally(() => {
        this.checking = false
        if (this.pending) {
          this.pending = false
          this.check()
        }
      })
  }

  private async elect() {
    const lock = join(this.dir, "holder.lock")
    const file = join(this.dir, "notice")
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const record = await createLockRecord("account event stream")
    try {
      await acquireLock(lock, record, { waitTimeoutMs: 0 })
    } catch (error) {
      if (!(error instanceof LockContentionError) || this.abort.signal.aborted) throw error
      if (!this.watcher) {
        try {
          this.watcher = watch(this.dir, { persistent: false }, (_, name) => {
            if (!name || name === "notice" || name === "holder.lock") this.check()
          })
          this.watcher.on("error", () => {
            this.watcher?.close()
            this.watcher = undefined
          })
        } catch {
          // Timed checks remain active.
        }
      }
      const notice = await readJson<Notice | null>(file, null)
      if (
        !notice ||
        notice.owner !== error.owner?.nonce ||
        typeof notice.up !== "boolean" ||
        !Number.isSafeInteger(notice.head) ||
        !Number.isSafeInteger(notice.revision)
      )
        throw error
      this.deliver(notice)
      return
    }
    const release = async () => {
      await releaseLock(lock, record)
    }
    const first = this.members.values().next().value
    if (!first) return release()
    this.release = release
    this.watcher?.close()
    clearInterval(this.timer)
    let notice: Notice = { owner: record.nonce, up: false, head: 0, revision: 0 }
    const publish = (patch: Partial<Notice>, cause?: string) => {
      if (this.abort.signal.aborted) return
      notice = { ...notice, ...patch }
      const snapshot = notice
      this.writes = this.writes
        .then(async () => {
          // One pending write is enough even during a burst of SSE frames.
          if (snapshot !== notice || this.abort.signal.aborted) return
          await writeJson(file, snapshot)
        })
        .catch(async () => {
          // Do not leave followers trusting a stale connected snapshot.
          this.abort.abort()
          this.last = undefined
          if (groups.get(this.dir) === this) groups.delete(this.dir)
          for (const member of this.members.keys()) member.onConnected(false, "stream publication failed")
          await release().catch((error) => console.warn("sync stream lock release failed", error.code))
        })
      this.deliver(snapshot, cause)
    }
    void streamLoop(
      {
        ...first,
        headers: () => (this.members.values().next().value ?? first).headers(),
      },
      {
        onConnected: (up, cause) =>
          publish({ up, revision: notice.revision + Number(up && this.last !== undefined) }, cause),
        onAdvanced: (head) => publish({ head }),
        onStateChanged: () => publish({ revision: notice.revision + 1 }),
      },
      this.abort.signal,
    )
  }
}
