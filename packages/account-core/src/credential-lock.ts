import { AsyncLocalStorage } from "node:async_hooks"
import { createHash } from "node:crypto"
import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { getProcessCommandName } from "@oh-my-opencode/memory-core/process-identity"
import {
  type LockClock,
  type LockHolder,
  type LockLease,
  LockWaitTimeoutError,
  withLock,
} from "@oh-my-opencode/team-core/team-state-store/locks"
import { accountHome, lockDirectoryIn } from "./account-home"
import { serviceOrigin, SignInError } from "./protocol"

export { accountHome }

// Per lock path, the turn the last same-process caller waits behind, and since when the caller at the head has held the
// file lock. Many sessions of one host take the same origin lock; racing each other on the file lock's 50 ms poll let one
// waiter lose every round and run out the wait bound while the lock changed hands under it (#15436). Only the head of
// this queue contends for the file lock, so that bound measures the wait for other processes alone. The registry lives
// on globalThis so every bundle that inlines this module in one process shares one queue.
interface LockQueue {
  tail: Promise<void>
  heldSince: number | null
}
interface CredentialLockRegistry {
  readonly held: AsyncLocalStorage<ReadonlyMap<string, LockLease>>
  readonly queues: Map<string, LockQueue>
}
const REGISTRY_KEY = Symbol.for("omo.service-auth.credential-lock")
const registry: CredentialLockRegistry = ((globalThis as Record<symbol, CredentialLockRegistry | undefined>)[
  REGISTRY_KEY
] ??= { held: new AsyncLocalStorage(), queues: new Map() })
const held = registry.held

// The same bound a cross-process waiter gets from the file lock: a same-process holder that keeps the lock this long is
// stuck, and every caller queued behind it fails with the sign-in lock error instead of waiting forever.
const IN_PROCESS_WAIT_MS = 15_000
const IN_PROCESS_POLL_MS = 50

/**
 * Waits until every earlier same-process caller of `lock` is done, and answers the turn's release and its queue. A
 * waiter gives up once the caller holding the file lock has held it for the bound, so a long but moving queue still gets
 * through; one that gives up still hands its turn on in order.
 */
async function takeTurn(lock: string): Promise<{ readonly release: () => void; readonly queue: LockQueue }> {
  const queue = registry.queues.get(lock) ?? { tail: Promise.resolve(), heldSince: null }
  registry.queues.set(lock, queue)
  const previous = queue.tail
  const mine = Promise.withResolvers<void>()
  const tail = previous.then(() => mine.promise)
  queue.tail = tail
  const release = (): void => {
    mine.resolve()
    if (queue.tail === tail) registry.queues.delete(lock)
  }
  let done = false
  void previous.then(() => {
    done = true
  })
  while (!done) {
    const heldFor = queue.heldSince === null ? 0 : Date.now() - queue.heldSince
    if (heldFor >= IN_PROCESS_WAIT_MS) {
      void previous.then(release)
      throw sameProcessHolder(lock, heldFor)
    }
    await Promise.race([previous, new Promise((resolve) => setTimeout(resolve, IN_PROCESS_POLL_MS))])
  }
  return { release, queue }
}

// Age decides only for a record whose owner cannot be checked: one torn by a crash between the exclusive create and the
// record write (no fsync, so a reboot leaves it empty), or a legacy record of a dead pid. A live owner is never stale
// whatever its age. Unbounded, a torn record held the lock for good and every credential read waited out the lock-wait
// bound and failed (#12989).
const CREDENTIAL_LOCK_STALE_AFTER_MS = 60_000

/**
 * The one per-origin lock and desktop generation record (account-transport-api v7 section 4.1). The CLI, desktop main
 * and the engine pin boundary all derive these paths here or with the same inputs; never pass a path around instead.
 */
export function credentialLockPaths(
  api: string,
  home = accountHome(),
): { readonly directory: string; readonly lock: string; readonly desktopRecord: string } {
  const id = createHash("sha256").update(serviceOrigin(api)).digest("hex")
  const directory = lockDirectoryIn(home)
  return {
    directory,
    lock: join(directory, `${id}.lock`),
    desktopRecord: join(directory, `${id}.desktop-generation.json`),
  }
}

/** The lease of the origin lock this async context already holds, or undefined outside that lock. */
export function heldCredentialLease(api: string, home = accountHome()): LockLease | undefined {
  return held.getStore()?.get(credentialLockPaths(api, home).lock)
}

/**
 * Writers and effect boundaries share one origin lock; nested session writes retain ownership and see the outer lease,
 * which the keychain helper needs to take the lock over for a mutation (#11262 design 3.6).
 */
export async function withCredentialLock<T>(
  api: string,
  action: (lease: LockLease) => Promise<T>,
  home = accountHome(),
  ownerTag = "cli-session",
  clock?: LockClock,
): Promise<T> {
  const { directory, lock } = credentialLockPaths(api, home)
  const owned = held.getStore()
  const outer = owned?.get(lock)
  if (outer !== undefined) return action(outer)
  const { release, queue } = await takeTurn(lock)
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    return await withLock(
      lock,
      async (lease) => {
        queue.heldSince = Date.now()
        try {
          return await held.run(new Map([...(owned ?? []), [lock, lease]]), () => action(lease))
        } finally {
          queue.heldSince = null
        }
      },
      { ownerTag, staleAfterMs: CREDENTIAL_LOCK_STALE_AFTER_MS, ...(clock === undefined ? {} : { clock }) },
    )
  } catch (error) {
    // Only this acquire's own wait: a timeout raised inside `action` belongs to another lock and keeps its own error.
    if (error instanceof LockWaitTimeoutError && error.lockPath === lock) throw await credentialLockBusy(error)
    throw error
  } finally {
    release()
  }
}

// A keychain helper finishes a mutation it already started within this long after its caller exits (helper session.c);
// a helper holding the lock for longer is stuck on a call nobody will answer.
const HELPER_FINISHING_MS = 60_000

const helperArgv0 = /(^|-)omo-keychain(-test)?$/

// Windows has no signals: `taskkill /F` is the one way to end a console process there.
const endCommand = (pid: number, force: boolean): string =>
  process.platform === "win32" ? `taskkill /PID ${pid} /F` : force ? `kill -9 ${pid}` : `kill ${pid}`

function duration(ms: number): string {
  const units = [
    [86_400_000, "day"],
    [3_600_000, "hour"],
    [60_000, "minute"],
    [1_000, "second"],
  ] as const
  for (const [size, unit] of units) {
    const count = Math.floor(ms / size)
    if (count >= 1) return `${count} ${unit}${count === 1 ? "" : "s"}`
  }
  return "under a second"
}

/** A holder in this very process kept the lock for the whole wait: a queued caller's bound, or a leaked lease. */
function sameProcessHolder(lock: string, heldForMs: number): SignInError {
  return new SignInError(
    `This omo process (pid ${process.pid}) has held OmO's sign-in lock (${lock}) for ${duration(heldForMs)} in another part of the same command and did not release it. Run the command again, and report it with /bug if it keeps failing.`,
  )
}

/**
 * The credential lock stayed held for the whole wait (#14029). Name the holder and the one action that frees it: a
 * keychain helper left behind by an earlier command holds it until it is killed (it ignores SIGTERM by design), so it
 * gets `kill -9`; any other process is asked to finish or be ended. Never the generic "unexpected error".
 */
async function credentialLockBusy(error: LockWaitTimeoutError): Promise<SignInError> {
  const holder: LockHolder | null = error.holder
  const name = holder === null ? null : await getProcessCommandName(holder.ownerPid)
  if (holder === null || name === null)
    return new SignInError(
      `OmO's sign-in lock stayed busy and its holder has exited or could not be read. Run the command again. If it keeps failing while no omo command is running, delete ${error.lockPath} and try again.`,
    )
  const pid = holder.ownerPid
  const age = Math.max(0, Date.now() - holder.acquiredAtEpochMs)
  const held = `has held OmO's sign-in lock (${error.lockPath}) for ${duration(age)}`
  // Same-process callers queue in-process (takeTurn), so this pid holds the file lock only through a lease taken outside
  // that queue (a direct withLock on this path) or one that leaked.
  if (pid === process.pid) return sameProcessHolder(error.lockPath, age)
  if (helperArgv0.test(name))
    return new SignInError(
      age < HELPER_FINISHING_MS
        ? `An OmO keychain helper (pid ${pid}) ${held} and is finishing a keychain change. Try again in a minute.`
        : `An OmO keychain helper (pid ${pid}) left behind by an earlier omo command ${held}. End it with \`${endCommand(pid, true)}\`, then run the command again.`,
    )
  return new SignInError(
    `Another process (pid ${pid}, ${name}) ${held}. Wait for it to finish, or end it with \`${endCommand(pid, false)}\`, then run the command again.`,
  )
}
