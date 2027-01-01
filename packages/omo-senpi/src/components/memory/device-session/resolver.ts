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
  // Repos whose last pass deferred because the memory repository had no first commit yet: the wake signal (the lifetime
  // of the account that pass resolved, or the repository's first commit, #13702), that account's id, and the stop of
  // the commit watch.
  const awaitingRepo = new Map<
    string,
    { readonly signal: AbortSignal; readonly account: string; readonly finish: () => void }
  >()
  // A joined device creates its repository; a failed creation (another writer holds the lock) is left to the retry.
  const createIfJoined = async (request: SyncSessionRequest, account: string): Promise<void> => {
    const joinedRepo = options.joinedRepo
    if (joinedRepo === undefined || !(await joinedRepo.joined(account)) || request.released?.aborted) return
    await joinedRepo.create(request).catch(() => undefined)
  }
  return async (request) => {
    const { paths, space, released } = request
    // The account was resolved on the pass that deferred; while the repository is still missing and that account is
    // still live, a retry asks no credential and makes no request (a keychain "Allow", not "Always Allow", would
    // otherwise prompt every time). Its signal aborting (signed out, channel closed, #13624) ends the wait: the account
    // is read again, so a signed-out device goes idle and an unavailable one reports why. A device that joined during
    // the wait creates its repository here (#14094), and the pass goes on to read the account and open the session.
    const waiting = awaitingRepo.get(paths.repo)
    if (waiting !== undefined && !waiting.signal.aborted) {
      const runtime = await options.loadRuntime()
      if (released?.aborted) return null
      if (!runtime.repoHasCommit(paths.repo)) await createIfJoined(request, waiting.account)
      if (released?.aborted) return null
      if (!runtime.repoHasCommit(paths.repo))
        throw new SyncSessionDeferredError(REPO_NOT_CREATED, undefined, waiting.signal)
    }
    waiting?.finish()
    const account = await options.source()
    if (released?.aborted || account === null) return null
    if (account.kind === "unavailable") return { idle: account.reason }
    const runtime = await options.loadRuntime()
    if (account.kind === "desktop" && (account.signal.aborted || !(await account.isCurrent()))) return null
    // The space binding lives in the repository's git config, and the repository is created at the first memory write,
    // never by a read or a session start (#13486). Until its first commit lands, the creation may still be writing that
    // config, so the session is deferred and the runner retries it.
    if (released?.aborted) return null
    const accountId = account.kind === "desktop" ? account.descriptor.accountId : account.accountId
    if (!runtime.repoHasCommit(paths.repo)) await createIfJoined(request, accountId)
    if (released?.aborted) return null
    if (!runtime.repoHasCommit(paths.repo)) {
      // The first memory write creates the repository: wake the deferred start at once instead of at the next backoff
      // step, which can be minutes away (#13702). The backoff timer stays the fallback.
      const committed = new AbortController()
      const ready = (): boolean => runtime.repoHasCommit(paths.repo)
      const stopWatch = watchFirstCommit(paths.repo, () => committed.abort(), ready)
      // The commit can land between the check above and the watch arming; ask once more after arming and wake only
      // if the commit is really there, so a reflog alone cannot trigger a wake loop.
      if (ready()) committed.abort()
      const signal = AbortSignal.any([account.signal, committed.signal])
      const finish = (): void => {
        released?.removeEventListener("abort", finish)
        signal.removeEventListener("abort", finish)
        stopWatch()
        if (awaitingRepo.get(paths.repo)?.signal === signal) awaitingRepo.delete(paths.repo)
      }
      if (signal.aborted || released?.aborted) finish()
      else {
        awaitingRepo.get(paths.repo)?.finish()
        awaitingRepo.set(paths.repo, { signal, account: accountId, finish })
        signal.addEventListener("abort", finish, { once: true })
        released?.addEventListener("abort", finish, { once: true })
      }
      throw new SyncSessionDeferredError(REPO_NOT_CREATED, undefined, signal)
    }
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
