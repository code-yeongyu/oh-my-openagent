// The production SyncSessionResolver: from the host's signed-in device (DeviceAccountSource) to one
// memory space's sync session. Signed out answers null; signed in but not yet joined (no trust pin,
// not a member) answers a typed idle reason; both open nothing and write nothing to the network. A
// session that later loses its sign-in (sign-out, revoked device) tells the runner, which closes
// the engine and goes idle.

import type {
  AccountSessionOutcome,
  AccountSessionOptions,
  GitSpaceConfig,
  listRemotes,
  repoHasCommit,
  resolveSpace,
} from "@oh-my-opencode/memory-core/sync-engine"
import type { DeviceKeyMaterial, DeviceKeyring } from "@oh-my-opencode/memory-core/keyring"
import { readFileSync } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

import type { SyncSessionRequest, SyncSessionResolution } from "../sync-runner"
import { SyncSessionDeferredError } from "../sync-session-deferred"
import type { DeviceAccountSource } from "./account-source"
import { watchPathCreated } from "./path-created-watch"

const REPO_NOT_CREATED = "the memory repository is not created yet; sync starts after the first memory write."

export interface DeviceSessionRuntime {
  readonly openAccountSession: (options: AccountSessionOptions) => Promise<AccountSessionOutcome>
  readonly deviceKeyringFromMaterial: (material: DeviceKeyMaterial) => Promise<DeviceKeyring>
  readonly isDeviceSyncOff: (pinDir: string, account: string, serviceDeviceId: string) => Promise<boolean>
  readonly GitSpaceConfig: typeof GitSpaceConfig
  readonly listRemotes: typeof listRemotes
  readonly repoHasCommit: typeof repoHasCommit
  readonly resolveSpace: typeof resolveSpace
}

/**
 * omo#14094 (LEAD ruling, option A with limits): a device that has joined the account (its trust pin exists, read from
 * the pin directory with no credential) gets its memory repository from the first-write seam, so the account's memory
 * arrives without a write here. The runner calls the resolver only while sync is on; a device that has not joined, and
 * every read, still create no identity storage (#13493).
 */
export interface JoinedRepoCreation {
  readonly joined: (account: string) => Promise<boolean>
  readonly create: (request: SyncSessionRequest) => Promise<void>
}

// Git writes logs/HEAD before publishing the loose ref, even for the first commit.
function branchPath(repo: string): string | undefined {
  const git = join(repo, ".git")
  try {
    const head = readFileSync(join(git, "HEAD"), "utf8").trim()
    const ref = head.match(/^ref: (refs\/heads\/[^\\:\s]+)$/)?.[1]
    if (ref && ref.split("/").every((part) => part && !part.startsWith("."))) return join(git, ref)
  } catch {
    // An incomplete repository can still finish on a later log event or retry.
    return undefined
  }
}

export function createDeviceSessionResolver(options: {
  readonly source: DeviceAccountSource
  /** Where this device keeps its per-account trust pins, outside every memory repository. */
  readonly pinDir: string
  readonly loadRuntime: () => Promise<DeviceSessionRuntime>
  readonly fetch?: typeof fetch
  readonly joinedRepo?: JoinedRepoCreation
  readonly warn?: (message: string) => void
  /** Watches for the repository's first commit; the default watches the filesystem (#13702). */
  readonly watchFirstCommit?: (repo: string, onCommitted: () => void, ready: () => boolean) => () => void
}): (request: SyncSessionRequest) => Promise<SyncSessionResolution> {
  const watchFirstCommit =
    options.watchFirstCommit ??
    ((repo: string, onCommitted: () => void, ready: () => boolean) =>
      watchPathCreated(
        join(repo, ".git", "logs", "HEAD"),
        onCommitted,
        undefined,
        (error) =>
          options.warn?.(`memory sync: cannot watch for the first commit (${String(error)}), waiting for retry`),
        { fireIfPresent: true, ready, nextTarget: () => branchPath(repo) },
      ))
  const awaitingRepo = new WeakMap<
    object,
    {
      account: string
      lifetime: AbortSignal
      signal: AbortSignal
      stopWatch?: () => void
    }
  >()
  // Another writer may hold the creation lock. Leave a failed creation to the next retry.
  const createIfJoined = async (request: SyncSessionRequest, account: string): Promise<void> => {
    const joinedRepo = options.joinedRepo
    if (joinedRepo === undefined || !(await joinedRepo.joined(account))) return
    await joinedRepo.create(request).catch(() => undefined)
  }
  return async (request) => {
    const { paths, space, waitSignal } = request
    const group = request.retryGroup ?? paths
    const waiting = awaitingRepo.get(group)
    const retry = waiting && !waiting.signal.aborted ? waiting : undefined
    const defer = (runtime: DeviceSessionRuntime, account: string, lifetime: AbortSignal): never => {
      // Only the watch belongs to this pass. A released start can still open and flush a readable repository.
      if (waitSignal?.aborted) throw new SyncSessionDeferredError(REPO_NOT_CREATED, undefined, lifetime)
      retry?.stopWatch?.()
      const committed = new AbortController()
      const signal = AbortSignal.any([lifetime, committed.signal])
      // Setup already checked Git. Events and the one late check can ask again once the watch is armed.
      let armed = false
      const ready = (): boolean => armed && runtime.repoHasCommit(paths.repo)
      const stopWatch = watchFirstCommit(paths.repo, () => committed.abort(), ready)
      armed = true
      const stopped = waitSignal ? AbortSignal.any([waitSignal, signal]) : signal
      if (stopped.aborted) stopWatch()
      else stopped.addEventListener("abort", stopWatch, { once: true })
      // Direct resolver callers have no pass signal and stop their own previous watch on the next call.
      awaitingRepo.set(group, { account, lifetime, signal, stopWatch: waitSignal ? undefined : stopWatch })
      // Git can publish during any watch attempt, including a retry that fails to arm.
      // Require a readable commit so an early log cannot cause a retry loop.
      // The backoff timer remains the fallback (#13702).
      if (ready()) committed.abort()
      throw new SyncSessionDeferredError(REPO_NOT_CREATED, undefined, signal)
    }
    // The account was resolved on the pass that deferred; while the repository is still missing and that account is
    // still live, a retry asks no credential and makes no request (a keychain "Allow", not "Always Allow", would
    // otherwise prompt every time). Its signal aborting (signed out, channel closed, #13624) ends the wait: the account
    // is read again, so a signed-out device goes idle and an unavailable one reports why. A device that joined during
    // the wait creates its repository here (#14094), and the pass goes on to read the account and open the session.
    if (retry) {
      const runtime = await options.loadRuntime()
      if (!runtime.repoHasCommit(paths.repo)) await createIfJoined(request, retry.account)
      if (!runtime.repoHasCommit(paths.repo)) defer(runtime, retry.account, retry.lifetime)
    }
    if (waiting && awaitingRepo.get(group) === waiting) {
      retry?.stopWatch?.()
      awaitingRepo.delete(group)
    }
    const account = await options.source()
    if (account === null) return null
    if (account.kind === "unavailable") return { idle: account.reason }
    const runtime = await options.loadRuntime()
    if (account.kind === "desktop" && (account.signal.aborted || !(await account.isCurrent()))) return null
    // The space binding lives in Git config. A first write or joined device (#14094) may still be creating it
    // until the first commit. A repository directory or reflog alone cannot tell us it is safe to bind (#13486).
    const accountId = account.kind === "desktop" ? account.descriptor.accountId : account.accountId
    if (!runtime.repoHasCommit(paths.repo)) await createIfJoined(request, accountId)
    if (!runtime.repoHasCommit(paths.repo)) defer(runtime, accountId, account.signal)
    const resolved = runtime.resolveSpace(new runtime.GitSpaceConfig(paths.repo), {
      profile: space.profile,
      remotes: runtime.listRemotes(space.projectDir),
    })
    // A repository that left its per-device local: space (#13720): its older journal is that space's.
    const legacy = resolved.legacySpaceId === null ? {} : { legacySpace: resolved.legacySpaceId }
    const ended = new Set<() => void>()
    if (account.kind === "desktop") {
      const opened = await runtime.openAccountSession({
        account: account.descriptor.accountId,
        serviceDeviceId: account.descriptor.serviceDeviceId,
        keyring: account.keyring,
        chain: account.chain,
        transport: account.transport,
        revocationView: account.revocationView,
        pinDir: options.pinDir,
        spaceId: Uint8Array.from(Buffer.from(resolved.spaceId, "hex")),
      })
      if (account.signal.aborted || !(await account.isCurrent())) return null
      if (!opened.ok) return { idle: opened.reason }
      return {
        ...opened.session,
        ...legacy,
        turnedOff: () =>
          runtime.isDeviceSyncOff(options.pinDir, account.descriptor.accountId, account.descriptor.serviceDeviceId),
        onEnded: (notify) => {
          if (account.signal.aborted) {
            notify()
            return () => undefined
          }
          account.signal.addEventListener("abort", notify, { once: true })
          return () => account.signal.removeEventListener("abort", notify)
        },
      }
    }
    const token = async (): Promise<string> => {
      try {
        const accessToken = await account.accessToken()
        if (!(await account.isCurrent())) {
          for (const notify of [...ended]) notify()
          throw new Error("memory sync: the account identity changed")
        }
        return accessToken
      } catch (error) {
        if (await account.signedOut()) for (const notify of [...ended]) notify()
        throw error
      }
    }
    const opened = await runtime.openAccountSession({
      baseUrl: account.api,
      token,
      account: account.accountId,
      serviceDeviceId: account.serviceDeviceId,
      keyring: await account.keyring(runtime.deviceKeyringFromMaterial),
      pinDir: options.pinDir,
      spaceId: Uint8Array.from(Buffer.from(resolved.spaceId, "hex")),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    })
    if (!opened.ok) return { idle: opened.reason }
    return {
      ...opened.session,
      ...legacy,
      turnedOff: () => runtime.isDeviceSyncOff(options.pinDir, account.accountId, account.serviceDeviceId),
      onEnded: (notify) => {
        ended.add(notify)
        return () => ended.delete(notify)
      },
    }
  }
}
