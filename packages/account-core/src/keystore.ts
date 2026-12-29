import { createHash, randomUUID } from "node:crypto"
import { basename } from "node:path"
import type { z } from "zod"
import { accountHome, ownOmoHome } from "./account-home"
import { signInRoute } from "./accounts-gate"
import { credentialSchema, type Credentials, serviceOrigin, SignInError } from "./protocol"
import type { HelperLease } from "./keychain-helper/client"
import {
  asKeystoreError,
  HelperMissingForOwnedItem,
  type KeychainHelperOptions,
} from "./keychain-helper/darwin-backend"
import {
  HelperDeleteRefused,
  HelperItemNotOwned,
  HelperOldSlotsFull,
  type WriteIntent,
} from "./keychain-helper/darwin-store"
import { bindKeychainHelper, type LockedStore, lockedStoreView } from "./keychain-helper/store-binding"
import { probeSecretServiceLock, type SecretServiceLockProbe } from "./secret-service-lock"
import { heldCredentialLease, withCredentialLock } from "./credential-lock"
import { type KeyringRelation, type OpenKeyringState, routeLinuxStore } from "./linux-store-route"
import { createStateFileStore } from "./state-file-store"
import { removeUnnamedParts, splitWindowsSecrets } from "./windows-split-secrets"

type SecretKey = { readonly service: string; readonly name: string }
export type SecretApi = {
  readonly get: (key: SecretKey) => Promise<string | null>
  readonly set: (key: SecretKey & { readonly value: string }) => Promise<void>
  readonly delete: (key: SecretKey) => Promise<boolean>
}
export type { LockedStore }
/** Where the stored sign-in lives: the OS store, or the private state file on a Linux machine with no Secret Service. */
export type CredentialStorage = "keyring" | "file"
export type SealedStore<T> = {
  readonly read: () => Promise<T | null>
  /** A read started now that never joins a coalesced read begun earlier; credential transactions use it under the lock. */
  readonly readAuthoritative: () => Promise<T | null>
  /**
   * `intent` matters only to the keychain helper: row 8b retires an unreadable item only on a fresh sign-in, and runs
   * `beforeRetire` first so the caller can report that discard.
   */
  readonly write: (value: T, intent?: WriteIntent, beforeRetire?: () => Promise<void>) => Promise<void>
  readonly clear: () => Promise<void>
  /** Before the session lock: settles any approval, so no access dialog is ever open while the lock is held. */
  readonly prepare?: () => Promise<void>
  /** The helper's view for this locked section (recovered first), or null when this store has no helper. */
  readonly underLock?: (lease: HelperLease) => Promise<LockedStore<T> | null>
  /** True while the last read came from an item the helper does not own yet: the token path then takes the lock once. */
  readonly migrationPending?: () => Promise<boolean>
  /** Where the last operation found or put the sign-in. */
  readonly storage?: () => CredentialStorage
}
export type CredentialStore = SealedStore<Credentials>

export class CredentialStoreError extends SignInError {}
export class KeychainLockedError extends CredentialStoreError {}
/**
 * The OS store refused to delete the sign-in while it was not locked (macOS errSecAuthFailed, a canceled or denied
 * access check): unlocking cannot help, so the message names the item to remove by hand. `osStatus` is the store's
 * status code when it reported one (non-secret; it tells locked, denied, canceled and timed-out apart in a log).
 */
export class KeychainDeleteRefusedError extends CredentialStoreError {
  readonly osStatus: number | undefined
  constructor(message: string, osStatus?: number) {
    super(message)
    this.osStatus = osStatus
  }
}
/** The keychain item's access list belongs to another program: unlocking does not help (#13757). */
export class KeychainItemNotOwnedError extends KeychainDeleteRefusedError {}
export class SecretServiceUnavailableError extends CredentialStoreError {}
/** OmO's own keychain (#13116) refused or cannot be reached; its message names the fix and is never generalized. */
export class DedicatedStoreError extends CredentialStoreError {}
export class InvalidCredentialState extends SignInError {}
/** The stored credential is no longer the identity and generation a caller captured. */
export class CredentialIdentityChanged extends Error {
  constructor() {
    super("The stored sign-in changed; the captured account is no longer current.")
  }
}
/** The OS store has not answered a read in time: it is waiting on a person (a keychain approval dialog, #11262). */
export class KeychainApprovalPendingError extends CredentialStoreError {}

/**
 * How long a read waits for an OS store that has not answered. An unanswered approval dialog blocks the native read
 * with no end, so a session path (memory sync, the memory tool, a host's token) gives up at a deadline and an
 * interactive command keeps waiting but says why.
 */
export type CredentialReadWait =
  | { readonly kind: "bounded"; readonly deadlineMs: number }
  | { readonly kind: "interactive"; readonly noticeAfterMs: number; readonly notice: (message: string) => void }

// A healthy read answers in tens of milliseconds (a whole `omo account show` took 68 ms in #11262; 64 parallel
// lookups settled in about 25 ms), so 5 s is far past any healthy read and far shorter than a person answering a dialog.
export const SESSION_READ_WAIT: CredentialReadWait = { kind: "bounded", deadlineMs: 5_000 }
export const INTERACTIVE_READ_WAIT: CredentialReadWait = {
  kind: "interactive",
  noticeAfterMs: 2_000,
  notice: (message) => process.stderr.write(`${message}\n`),
}

// One OS read per credential per process: a read the OS has not answered is shared by every later caller, so an open
// dialog holds one parked native read and one prompt, never one more per sync request, even after deadlines expire.
// Settled answers are never cached: another process can rotate the single-use token before the next read.
const processReads = new WeakMap<SecretApi, Map<string, Promise<string | null>>>()

// The OS store refused because it is locked and may not ask the person (macOS errSecInteractionNotAllowed,
// a locked libsecret keyring). Callers must surface this as its own outcome, never as a prompt.
const LOCKED = /-25308|errSecInteractionNotAllowed|interaction is not allowed|locked collection/i
const UNLOCKED_REUSE_MS = 30_000
// The stderr fallback notice is once per PROCESS: a command (or a host) may build several stores. The flag lives
// in the printing notice so a quiet store (a host under a TUI) can never use up the person's one notice.
let fallbackNoticed = false
const stderrNoticeOncePerProcess = (message: string): void => {
  if (fallbackNoticed) return
  fallbackNoticed = true
  process.stderr.write(`${message}\n`)
}
export const quietNotice = (_message: string): void => {}
const isLocked = (error: unknown): boolean =>
  error instanceof Error &&
  (LOCKED.test(error.message) || LOCKED.test(String((error as { code?: unknown }).code ?? "")))
// Bun.secrets names a refused access check with its own code and ends the message with "(code: <OSStatus>)"; the
// keychain helper's reply carries `status`.
const REFUSED = /^ERR_SECRETS_(AUTH_FAILED|USER_CANCELED|ACCESS_DENIED|INTERACTION_REQUIRED)$/
const osStatusOf = (error: unknown): number | undefined => {
  if (!(error instanceof Error)) return undefined
  const status = (error as { status?: unknown }).status
  if (typeof status === "number") return status
  const found = /\(code: (-?\d+)\)/.exec(error.message) ?? /\((-\d+)\)/.exec(error.message)
  return found?.[1] === undefined ? undefined : Number(found[1])
}
/** The store's own code and number, never its text, which could repeat a secret. */
const reasonOf = (error: unknown): string => {
  const code = error instanceof Error ? String((error as { code?: unknown }).code ?? "") : ""
  const parts = [/^ERR_SECRETS_[A-Z_]+$/.test(code) ? code : "", osStatusOf(error) ?? ""].filter((part) => part !== "")
  return parts.length === 0 ? "" : ` (${parts.join(", ")})`
}
const isRefusal = (error: unknown): boolean =>
  osStatusOf(error) !== undefined ||
  (error instanceof Error && REFUSED.test(String((error as { code?: unknown }).code ?? "")))

/** One device and key pair (and account, when both name one): the same sign-in, whatever its tokens. */
const sameCredentialIdentity = (current: Credentials, value: Credentials): boolean =>
  current.device.id === value.device.id &&
  current.signingPrivateKey === value.signingPrivateKey &&
  current.sealingPrivateKey === value.sealingPrivateKey &&
  (value.accountId === undefined || current.accountId === undefined || current.accountId === value.accountId)

/**
 * How the keyring's sign-in relates to the one in Linux's state file (#13640 review M1): the file may move over it only
 * when it is the same sign-in at the same generation with a token at least as fresh.
 */
const relateCredentials = (keyring: Credentials, file: Credentials): KeyringRelation =>
  !sameCredentialIdentity(keyring, file) ||
  (keyring.credentialGeneration !== undefined &&
    file.credentialGeneration !== undefined &&
    keyring.credentialGeneration !== file.credentialGeneration)
    ? "other"
    : Date.parse(keyring.accessTokenExpiresAt) <= Date.parse(file.accessTokenExpiresAt)
      ? "older"
      : "newer"

export function credentialId(api: string): string {
  return createHash("sha256").update(serviceOrigin(api)).digest("hex")
}

/**
 * The name of the sign-in's entry in the OS store, which every omo of a person shares. An omo home other than the default
 * one has an entry of its own, as it has its own lock and account files: one entry under two locks would be renewed by
 * two processes at once (#12978).
 */
export function credentialEntryName(api: string, home: string = accountHome()): string {
  const omoHome = ownOmoHome(home)
  if (omoHome === undefined) return credentialId(api)
  return createHash("sha256")
    .update(`${serviceOrigin(api)}\n${omoHome}`)
    .digest("hex")
}

export function createCredentialStore(
  api: string,
  options: {
    readonly secrets?: SecretApi | null
    readonly platform?: NodeJS.Platform
    readonly lockProbe?: SecretServiceLockProbe
    readonly notice?: (message: string) => void
    readonly wait?: CredentialReadWait
    readonly home?: string
    readonly keychainHelper?: KeychainHelperOptions
  } = {},
): CredentialStore {
  const store = createSealedStore(
    api,
    "omo-cli",
    credentialSchema,
    options.secrets,
    options.platform,
    options.lockProbe,
    options.notice,
    options.wait,
    (current, value) => {
      const sameIdentity = current !== null && sameCredentialIdentity(current, value)
      const accountId = value.accountId ?? (sameIdentity ? current?.accountId : undefined)
      // An incoming snapshot cannot restore its old generation after A -> B -> A or clear.
      return {
        ...value,
        ...(accountId === undefined ? {} : { accountId }),
        credentialGeneration: sameIdentity ? (current?.credentialGeneration ?? randomUUID()) : randomUUID(),
      }
    },
    options.keychainHelper,
    { ...(options.home === undefined ? {} : { home: options.home }), relate: relateCredentials },
  )
  // One helper view per locked section, shared by every call in it and recovered once at its start (design 3.4, 3.6).
  const sections = new WeakMap<HelperLease, Promise<LockedStore<Credentials> | null>>()
  const underLock = (lease: HelperLease): Promise<LockedStore<Credentials> | null> => {
    const known = sections.get(lease)
    if (known !== undefined) return known
    const view = (async () => {
      const opened = (await store.underLock?.(lease)) ?? null
      await opened?.recover()
      return opened
    })()
    sections.set(lease, view)
    return view
  }
  const held = async (): Promise<LockedStore<Credentials> | null> => {
    const lease = heldCredentialLease(api, options.home)
    return lease === undefined ? null : underLock(lease)
  }
  const locked = async (
    helper: (view: LockedStore<Credentials>) => Promise<void>,
    plain: () => Promise<void>,
  ): Promise<void> => {
    if (heldCredentialLease(api, options.home) === undefined) await store.prepare?.()
    await withCredentialLock(
      api,
      async (lease) => {
        const view = await underLock(lease)
        await (view === null ? plain() : helper(view))
      },
      options.home,
    )
  }
  return {
    // Under the lock every read is the helper view's own: fresh, and never one that may open a dialog.
    read: async () => {
      const view = await held()
      return view === null ? store.read() : view.read()
    },
    readAuthoritative: async () => {
      const view = await held()
      return view === null ? store.readAuthoritative() : view.read()
    },
    write: (value, intent, beforeRetire) =>
      locked(
        (view) => view.write(value, intent, beforeRetire),
        () => store.write(value),
      ),
    clear: () => locked((view) => view.clear(), store.clear),
    ...(store.prepare === undefined ? {} : { prepare: store.prepare }),
    underLock,
    ...(store.migrationPending === undefined ? {} : { migrationPending: store.migrationPending }),
    ...(store.storage === undefined ? {} : { storage: store.storage }),
  }
}

/** Once at omo's start, on Windows: tidies up entries of a split sign-in that an interrupted write or an older omo left. */
export async function tidyWindowsSignIn(
  api: string,
  options: { readonly secrets?: SecretApi; readonly platform?: NodeJS.Platform; readonly home?: string } = {},
): Promise<void> {
  if ((options.platform ?? process.platform) !== "win32") return
  const secrets = options.secrets ?? (typeof Bun === "undefined" ? undefined : Bun.secrets)
  if (secrets === undefined) return
  await removeUnnamedParts(secrets, { service: "omo-cli", name: credentialEntryName(api, options.home) }, (action) =>
    withCredentialLock(api, action, options.home),
  )
}

export function createSealedStore<T>(
  api: string,
  namespace: "omo-cli" | "omo-cli-v2" | "omo-cli-revocations-v2",
  schema: z.ZodType<T>,
  secrets: SecretApi | null = typeof Bun === "undefined" ? null : Bun.secrets,
  platform: NodeJS.Platform = process.platform,
  lockProbe: SecretServiceLockProbe = probeSecretServiceLock,
  notice: (message: string) => void = stderrNoticeOncePerProcess,
  wait: CredentialReadWait = SESSION_READ_WAIT,
  amendWrite?: (previous: T | null, next: T) => T,
  keychainHelper?: KeychainHelperOptions,
  linux: {
    readonly home?: string
    /** Absent, only a byte-identical keyring item counts as the file's own sign-in. */
    readonly relate?: (keyring: T, file: T) => KeyringRelation
  } = {},
): SealedStore<T> {
  const { home } = linux
  const parseStored = (value: string): T => {
    try {
      return schema.parse(JSON.parse(value))
    } catch {
      throw new InvalidCredentialState(
        signInRoute() === "cli"
          ? "Stored sign-in data is invalid. Run omo account forget, then omo login."
          : "The OmO sign-in saved on this computer can't be read. Run omo account forget to remove it, then sign in again from the OmO desktop app on this computer, or with omo login in a terminal.",
      )
    }
  }
  // The previous value a generation is assigned from; an invalid item is replaced, never a reason to refuse the write.
  const previousOf = (raw: string | null): T | null => {
    if (raw === null) return null
    try {
      return schema.parse(JSON.parse(raw))
    } catch {
      return null
    }
  }
  const codec = {
    parse: parseStored,
    serialize: (value: T) => JSON.stringify(schema.parse(value)),
    ...(amendWrite === undefined ? {} : { amend: (raw: string | null, next: T) => amendWrite(previousOf(raw), next) }),
  }
  const stateFile =
    platform === "linux"
      ? createStateFileStore({
          api,
          name: `${namespace}-${credentialId(api)}.json`,
          codec,
          failure: (message) => new CredentialStoreError(message),
          ...(home === undefined ? {} : { home }),
        })
      : null
  if (!secrets) {
    if (stateFile !== null) return { ...stateFile, storage: () => "file" }
    throw new CredentialStoreError(
      "OmO sign-in needs Bun 1.4 or newer with OS credential storage. No file fallback is available.",
    )
  }
  // Linux keeps the sign-in in the private state file when no Secret Service exists (#7185b); only the other
  // platforms can promise that nothing is saved to a file.
  const neverInAFile = platform === "linux" ? "" : " Credentials are never saved to a file."
  const platformName =
    platform === "darwin"
      ? "macOS Keychain"
      : platform === "linux"
        ? "Linux Secret Service (libsecret and an unlocked keyring)"
        : platform === "win32"
          ? "Windows Credential Manager"
          : null
  if (platformName === null) throw new SignInError("This platform has no supported OS credential store.")
  const key = { service: namespace, name: credentialEntryName(api, home) }
  const ownHome = ownOmoHome(home ?? accountHome()) !== undefined
  const slot = `${key.service}\n${key.name}`
  const helper = bindKeychainHelper({
    platform,
    namespace,
    secrets,
    key,
    ownHome,
    background: wait.kind === "bounded",
    origin: api,
    notice,
    pending: (message) => new KeychainApprovalPendingError(message),
    ...(keychainHelper === undefined ? {} : { options: keychainHelper }),
  })
  secrets = platform === "win32" ? splitWindowsSecrets(helper.secrets) : helper.secrets
  const readsOf = (api: SecretApi): Map<string, Promise<string | null>> => {
    const known = processReads.get(api)
    if (known !== undefined) return known
    const created = new Map<string, Promise<string | null>>()
    processReads.set(api, created)
    return created
  }
  const forget = (api: SecretApi) => {
    readsOf(api).delete(slot)
  }
  const sharedRead = (api: SecretApi): Promise<string | null> => {
    const reads = readsOf(api)
    const pending = reads.get(slot)
    if (pending !== undefined) return pending
    const read = Promise.resolve().then(() => api.get(key))
    const done = () => {
      if (reads.get(slot) === read) reads.delete(slot)
    }
    read.then(done, done)
    reads.set(slot, read)
    return read
  }
  const waiting =
    platform === "darwin"
      ? `macOS Keychain is waiting for your approval: answer the "${basename(process.execPath)} wants to access key ${namespace}" dialog ("Always Allow" stops it asking again)`
      : `${platformName} has not answered; it may be waiting for your approval or an unlock in a system dialog`
  const helperWaiting = `macOS Keychain is waiting for your approval: answer the "OmO's keychain helper wants to access key ${namespace}" dialog`
  const answered = async (api: SecretApi, fresh = false): Promise<string | null> => {
    const waitingFor = helper.isHelperReader(api) ? helperWaiting : waiting
    const read = fresh ? Promise.resolve().then(() => api.get(key)) : sharedRead(api)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      if (wait.kind === "interactive") {
        timer = setTimeout(() => wait.notice(`omo: ${waitingFor}.`), wait.noticeAfterMs)
        return await read
      }
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new KeychainApprovalPendingError(`${waitingFor}, then try again.${neverInAFile}`)),
          wait.deadlineMs,
        )
      })
      return await Promise.race([read, expired])
    } finally {
      clearTimeout(timer)
    }
  }
  // #13116: a Mac whose login keychain stays locked (another user at the screen, nobody signed in) can opt in to OmO's
  // own keychain; the hint is the only place that names it, and nothing switches stores on its own.
  const lockedHint =
    platform !== "darwin"
      ? ""
      : ownHome
        ? " An omo with an OMO_HOME of its own keeps its sign-in only in the login keychain: over SSH, run security unlock-keychain first, or use the default omo home."
        : " On an unattended Mac, omo account store enable keeps the sign-in in OmO's own keychain."
  const unavailable = (error: unknown) =>
    isLocked(error)
      ? new KeychainLockedError(`${platformName} is locked. Unlock it, then try again.${neverInAFile}${lockedHint}`)
      : new CredentialStoreError(
          `Cannot access ${platformName}${reasonOf(error)}. Unlock or enable the OS credential store and try again.${neverInAFile}`,
        )
  // libsecret answers a locked collection by asking the keyring to show its unlock prompt, so on Linux the
  // Locked property is read over D-Bus BEFORE any secret call and a locked collection is never touched (it never falls
  // back to the state file either: the keyring stays preferred whenever one exists). No Secret Service on the bus sends
  // the sign-in to the private state file (#7185b); a probe that cannot answer (no gdbus binary, a bus that did not
  // reply) asks libsecret directly, as before the probe existed: login must never depend on gdbus.
  // An unlocked answer is reused for a short while: one CLI command probes once, while a long-lived host (the
  // senpi memory session) still notices a keyring that auto-locked later. Trade-off: a keyring that auto-locks
  // inside that window can still reach libsecret, which may then show its unlock prompt once.
  let unlockedUntil = 0
  const keyringState = async (): Promise<OpenKeyringState> => {
    if (Date.now() < unlockedUntil) return "unlocked"
    const lock = await lockProbe()
    if (lock === "locked") throw new KeychainLockedError(`${platformName} is locked. Unlock it, then try again.`)
    if (lock === "unlocked") unlockedUntil = Date.now() + UNLOCKED_REUSE_MS
    return lock
  }
  const rawRead = async (fresh: boolean): Promise<string | null> => {
    const backend = await helper.backend()
    try {
      if (backend === null) await helper.guardHelperless()
      return await answered(backend === null ? secrets : helper.reader(backend), fresh)
    } catch (error) {
      if (error instanceof KeychainApprovalPendingError || error instanceof DedicatedStoreError) throw error
      if (error instanceof HelperMissingForOwnedItem) throw new CredentialStoreError(error.message)
      throw unavailable(error)
    }
  }
  const parsedRead = async (fresh: boolean): Promise<T | null> => {
    const value = await rawRead(fresh)
    return value === null ? null : parseStored(value)
  }
  // A delete the store refused while unlocked: retrying or unlocking cannot help, removing the item by hand can.
  const deleteRefused = (error: unknown): KeychainDeleteRefusedError => {
    const status = osStatusOf(error)
    const code = status === undefined ? "" : ` (${platform === "darwin" ? "OSStatus" : "status"} ${status})`
    return new KeychainDeleteRefusedError(
      platform === "darwin"
        ? `macOS Keychain refused to remove the OmO sign-in${code}. The keychain is not locked, so unlocking it does not help: open Keychain Access, delete the "${namespace}" item for OmO, then try again.`
        : `${platformName} refused to remove the OmO sign-in${code}. Remove the "${namespace}" entry with your system's credential manager, then try again.`,
      status,
    )
  }
  const clearFailure = (error: unknown) =>
    !isLocked(error) && isRefusal(error) ? deleteRefused(error) : unavailable(error)
  const lockedFailure = (error: unknown): unknown => {
    const mapped = asKeystoreError(error, (message) => new KeychainApprovalPendingError(message))
    if (error instanceof HelperOldSlotsFull) return new CredentialStoreError(error.message)
    if (error instanceof HelperItemNotOwned)
      return isLocked(error.cause)
        ? unavailable(error.cause)
        : new KeychainItemNotOwnedError(error.message, osStatusOf(error.cause))
    if (error instanceof HelperDeleteRefused) return deleteRefused(error)
    if (mapped instanceof KeychainApprovalPendingError || mapped instanceof SignInError) return mapped
    if (mapped instanceof Error && mapped.name === "LockLeaseLostError") return mapped
    return unavailable(mapped)
  }
  const keyring: SealedStore<T> = {
    read: () => parsedRead(false),
    readAuthoritative: () => parsedRead(true),
    // Only the approval matters here: an unreadable value is the locked section's to report or replace (forget, --replace).
    async prepare() {
      if ((await helper.backend()) !== null) await rawRead(false)
    },
    async underLock(lease) {
      const backend = await helper.backend()
      if (backend === null) return null
      return lockedStoreView(backend, lease, codec, lockedFailure, () => forget(helper.reader(backend)))
    },
    migrationPending: async () => (await helper.backend())?.migrationPending() ?? false,
    async write(value) {
      // One OS-store replacement commits the rotating token and its access token together.
      if ((await helper.backend()) !== null)
        throw new Error("OmO's keychain helper writes only under the session lock.")
      try {
        // A parked/coalesced read may predate another process's write. Never use it to
        // assign a generation, and never let it block an otherwise usable writer.
        const next = amendWrite === undefined ? value : amendWrite(previousOf(await answered(secrets, true)), value)
        await secrets.set({ ...key, value: JSON.stringify(schema.parse(next)) })
      } catch (error) {
        throw unavailable(error)
      }
      forget(secrets)
    },
    async clear() {
      if ((await helper.backend()) !== null)
        throw new Error("OmO's keychain helper deletes only under the session lock.")
      try {
        await secrets.delete(key)
      } catch (error) {
        throw clearFailure(error)
      }
      forget(secrets)
    },
    storage: () => "keyring",
  }
  if (stateFile === null) return keyring
  return routeLinuxStore({
    api,
    keyring,
    file: stateFile,
    probe: keyringState,
    notice,
    ...(home === undefined ? {} : { home }),
    async relation(text) {
      let stored: string | null
      try {
        stored = await answered(secrets, true)
      } catch (error) {
        throw error instanceof CredentialStoreError ? error : unavailable(error)
      } finally {
        forget(secrets)
      }
      if (stored === null) return "empty"
      if (stored === text) return "older"
      const inKeyring = previousOf(stored)
      const inFile = previousOf(text)
      if (inKeyring === null || inFile === null || linux.relate === undefined) return "other"
      return linux.relate(inKeyring, inFile)
    },
    // The keyring must hand back exactly the text it was given before the file may go.
    async moveToKeyring(text) {
      try {
        await secrets.set({ ...key, value: text })
        if ((await answered(secrets, true)) !== text)
          throw new CredentialStoreError(
            `${platformName} did not return the sign-in it was given; it stays in the private file until it does.`,
          )
      } catch (error) {
        throw error instanceof CredentialStoreError ? error : unavailable(error)
      } finally {
        forget(secrets)
      }
    },
  })
}
