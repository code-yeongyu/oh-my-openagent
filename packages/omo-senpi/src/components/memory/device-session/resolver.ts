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
  // Only a retry can reuse the account id without another keychain prompt. Never share a watch between passes.
  const waiting = new WeakMap<object, { id: string; account: AbortSignal; stop?: () => void }>()
  return async (request) => {
    const { paths, space, signal } = request
    if (signal?.aborted) return null
    const group = request.retryGroup ?? paths
    const previous = waiting.get(group)
    previous?.stop?.()
    waiting.delete(group)

    const ensureCommit = async (runtime: DeviceSessionRuntime, id: string, account: AbortSignal): Promise<void> => {
      if (runtime.repoHasCommit(paths.repo)) return
      const ended = signal ? AbortSignal.any([signal, account]) : account
      const joined = options.joinedRepo
      if (joined && (await joined.joined(id)) && !ended.aborted) await joined.create(request).catch(() => undefined)
      if (ended.aborted || runtime.repoHasCommit(paths.repo)) return

      const committed = new AbortController()
      const ready = (): boolean => runtime.repoHasCommit(paths.repo)
      const stop = watchFirstCommit(paths.repo, () => committed.abort(), ready)
      if (ready()) committed.abort()
      const wake = AbortSignal.any([account, committed.signal])
      const finish = (): void => {
        signal?.removeEventListener("abort", finish)
        wake.removeEventListener("abort", finish)
        stop()
      }
      if (wake.aborted || signal?.aborted) finish()
      else {
        waiting.set(group, signal ? { id, account } : { id, account, stop: finish })
        wake.addEventListener("abort", finish, { once: true })
        signal?.addEventListener("abort", finish, { once: true })
      }
      throw new SyncSessionDeferredError(REPO_NOT_CREATED, undefined, wake)
    }
    if (previous && !previous.account.aborted) {
      const unbind = request.bindAccount?.(previous.account)
      const runtime = await options.loadRuntime()
      if (signal?.aborted) return null
      if (!previous.account.aborted) await ensureCommit(runtime, previous.id, previous.account)
      if (signal?.aborted) return null
      unbind?.()
      if (previous.account.aborted) throw new SyncSessionDeferredError(REPO_NOT_CREATED, undefined, previous.account)
    }
    const account = await options.source()
    if (signal?.aborted || account === null) return null
    if (account.kind === "unavailable") return { idle: account.reason }
    if (account.signal.aborted) {
      if (account.kind === "desktop") return null
      throw new SyncSessionDeferredError(REPO_NOT_CREATED, undefined, account.signal)
    }
    request.bindAccount?.(account.signal)
    const cancelled = (): boolean => !!signal?.aborted || account.signal.aborted
    const runtime = await options.loadRuntime()
    if (cancelled()) return null
    if (account.kind === "desktop" && (!(await account.isCurrent()) || cancelled())) return null
    const accountId = account.kind === "desktop" ? account.descriptor.accountId : account.accountId
    await ensureCommit(runtime, accountId, account.signal)
    if (cancelled()) return null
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
      if (cancelled() || !(await account.isCurrent()) || cancelled()) return null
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
    // The engine also uses this callback during its final flush, after the start pass has ended.
    let opening = true
    const token = async (): Promise<string> => {
      try {
        if (opening) signal?.throwIfAborted()
        const accessToken = await account.accessToken()
        if (opening) signal?.throwIfAborted()
        const current = await account.isCurrent()
        if (opening) signal?.throwIfAborted()
        if (!current) {
          for (const notify of [...ended]) notify()
          throw new Error("memory sync: the account identity changed")
        }
        return accessToken
      } catch (error) {
        if (opening && cancelled()) throw error
        if ((await account.signedOut()) && !(opening && cancelled())) for (const notify of [...ended]) notify()
        throw error
      }
    }
    const keyring = await account.keyring(runtime.deviceKeyringFromMaterial)
    if (cancelled()) return null
    const opened = await runtime.openAccountSession({
      baseUrl: account.api,
      token,
      account: account.accountId,
      serviceDeviceId: account.serviceDeviceId,
      keyring,
      pinDir: options.pinDir,
      spaceId: Uint8Array.from(Buffer.from(resolved.spaceId, "hex")),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    })
    if (cancelled()) return null
    opening = false
    if (!opened.ok) return { idle: opened.reason }
    return {
      ...opened.session,
      ...legacy,
      turnedOff: () => runtime.isDeviceSyncOff(options.pinDir, account.accountId, account.serviceDeviceId),
      onEnded: (notify) => {
        ended.add(notify)
        account.signal.addEventListener("abort", notify, { once: true })
        return () => {
          account.signal.removeEventListener("abort", notify)
          ended.delete(notify)
        }
      },
    }
  }
}
