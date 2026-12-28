import { userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { join } from "node:path"
import { accountHome, lockDirectoryIn } from "../account-home"
import { CredentialStoreError, DedicatedStoreError } from "../keystore"
import { type HelperAccess, resolveHelperAccess } from "./access"
import { type ApprovalCache, processApprovalCache } from "./approval-cache"
import { ACL_DENIAL_MESSAGE, HelperReadError, readThroughHelper, type Row8bChoice } from "./darwin-read"
import { lockedDarwinStore, type LockedDarwinStore } from "./darwin-store"
import { type DedicatedStoreState, dedicatedStoreUnreadable } from "./dedicated-store"
import type { HelperLease } from "./client"
import { storeCandidates } from "./location"
import { type MarkerProbe, probeOwnerMarker } from "./owner-marker"
import { keychainProcessState } from "./process-state"
import { promptLockAt } from "./prompt-lock"
import { gatedSecrets, silentSecrets } from "./secrets-gate"

type SecretKey = { readonly service: string; readonly name: string }
type Secrets = {
  readonly get: (key: SecretKey) => Promise<string | null>
  readonly set: (key: SecretKey & { readonly value: string }) => Promise<void>
  readonly delete: (key: SecretKey) => Promise<boolean>
}

/**
 * Row 9b (addendum, ruled 2026-10-28): the item is helper-owned but no verified helper exists on this machine.
 * "reinstall-notice" (default) fails with a one-line notice and no dialog; "dialog" takes today's read, which prompts.
 */
export type Row9bChoice = "reinstall-notice" | "dialog"
const ROW_9B_DEFAULT: Row9bChoice = "reinstall-notice"

/** Entry points with their own layout (the compiled binary's `execDir`, the desktop runtime) register their copy first. */
export function registerHelperCandidates(paths: readonly string[]): void {
  const { entryCandidates } = keychainProcessState()
  entryCandidates.unshift(...paths.filter((path) => !entryCandidates.includes(path)))
}

/**
 * One resolution per process, shared by every bundled copy. An `unavailable` result (a transient pin or copy failure)
 * is not kept: the next resolve tries again, so a long-lived process does not stay on the helper-less path.
 */
export const helperAccess = (port: string): Promise<HelperAccess> =>
  sharedHelperAccess(() => {
    const { entryCandidates } = keychainProcessState()
    return resolveHelperAccess(
      storeCandidates({
        registered: entryCandidates,
        moduleUrl: import.meta.url,
        execPath: process.execPath,
        home: userHomeDir(),
      }),
      { port },
    )
  })

export function sharedHelperAccess(resolve: () => Promise<HelperAccess>): Promise<HelperAccess> {
  const state = keychainProcessState()
  if (state.helperAccess !== undefined) return state.helperAccess
  const started = resolve()
  state.helperAccess = started
  void started.then(
    (access) => {
      if (access.kind === "unavailable" && state.helperAccess === started) state.helperAccess = undefined
    },
    () => {
      if (state.helperAccess === started) state.helperAccess = undefined
    },
  )
  return started
}

export class HelperMissingForOwnedItem extends Error {}

/** The error shapes keystore.ts already maps: a locked keychain carries -25308; a pending approval is its own kind. */
export function asKeystoreError(error: unknown, pending: (message: string) => Error): unknown {
  if (!(error instanceof HelperReadError)) return error
  if (error.failure === "pending") return pending(error.message)
  if (error.failure === "locked") return Object.assign(new Error(error.message), { code: "-25308" })
  if (error.failure === "acl") return new CredentialStoreError(ACL_DENIAL_MESSAGE)
  if (error.failure === "dedicated") return new DedicatedStoreError(error.message)
  return error
}

/** What a test (or an entry point) may substitute; production uses the defaults. */
export type KeychainHelperOptions = {
  readonly access?: () => Promise<HelperAccess>
  readonly ownerMarker?: MarkerProbe
  readonly silently?: <T>(run: () => Promise<T>) => Promise<T>
  readonly home?: string
  readonly row8b?: Row8bChoice
  readonly row9b?: Row9bChoice
  readonly cache?: ApprovalCache
  readonly handOff?: () => Promise<boolean>
  readonly noDialog?: boolean
  /** Where OmO's own keychain stands (#13116); defaults to the folder and marker under this user's home. */
  readonly dedicatedStore?: () => DedicatedStoreState
}

export type DarwinBackend = {
  /** The read every caller outside the session lock shares (it may show the one plain approval dialog). */
  readonly read: () => Promise<string | null>
  readonly underLock: (lease: HelperLease) => LockedDarwinStore
  /** The last read outside the lock found a value the helper does not own yet; only a locked section migrates it. */
  readonly migrationPending: () => boolean
}

export function createDarwinBackend(options: {
  readonly access: Extract<HelperAccess, { kind: "ready" }>
  readonly secrets: Secrets
  readonly service: string
  readonly account: string
  readonly background: boolean
  readonly notice: (message: string) => void
  readonly home?: string
  readonly row8b?: Row8bChoice
  readonly silently?: <T>(run: () => Promise<T>) => Promise<T>
  readonly cache?: ApprovalCache
  readonly handOff?: () => Promise<boolean>
  readonly noDialog?: boolean
  /** OmO's own keychain (#13116 r2 finding 1): every call names it, and nothing here reaches the login keychain. */
  readonly dedicated?: boolean
}): DarwinBackend {
  if (options.dedicated === true) return createDarwinBackend({ ...dedicatedOptions(options), dedicated: false })
  const silently = options.silently ?? silentSecrets
  const key = { service: options.service, name: options.account }
  const deps = {
    account: options.account,
    access: options.access,
    cache: options.cache ?? processApprovalCache(),
    background: options.background,
    takePromptLock: promptLockAt(
      join(lockDirectoryIn(options.home ?? accountHome()), `${options.account}.keychain-prompt`),
    ),
    ownSilentGet: () => silently(() => options.secrets.get(key)),
    ownOverwrite: (value: string) => silently(() => options.secrets.set({ ...key, value })),
    ownDelete: (name: string) =>
      name === options.account
        ? gatedSecrets(() => options.secrets.delete({ ...key, name }))
        : silently(() => options.secrets.delete({ ...key, name })),
    notice: options.notice,
    ...(options.row8b === undefined ? {} : { row8b: options.row8b }),
    ...(options.handOff === undefined ? {} : { handOff: options.handOff }),
    noDialog: options.noDialog === true,
  }
  let unowned = false
  return {
    read: async () => {
      const result = await readThroughHelper(deps, true)
      unowned = result.kind === "value" && result.source !== "owned"
      return result.kind === "value" ? result.value : null
    },
    underLock: (lease) => lockedDarwinStore(deps, lease),
    migrationPending: () => unowned,
  }
}

const NO_LOGIN_KEYCHAIN = "OmO's own keychain is active; omo does not touch the login keychain."

/** #17315: an active store this user cannot read is refused before any helper call, never read as signed out. */
export const dedicatedStoreUnreadableError = (): DedicatedStoreError =>
  new DedicatedStoreError(dedicatedStoreUnreadable())

/** r2 finding 1: with OmO's own keychain active there is no helper-less path, so a missing helper is a hard error. */
export const dedicatedHelperMissing = (): DedicatedStoreError =>
  new DedicatedStoreError(
    "OmO's own keychain is active on this Mac, but OmO's keychain helper is missing or failed its signature check. Reinstall omo, then try again. omo never falls back to the login keychain.",
  )

// No foreign-identity item can exist in an OmO-created keychain, so the own-identity steps (Bun.secrets on the login
// keychain) are not wired, the creator hand-off is off and no dialog is ever shown.
function dedicatedOptions<O extends Parameters<typeof createDarwinBackend>[0]>(options: O): O {
  const access = options.access
  return {
    ...options,
    access: { ...access, call: (call, lease) => access.call({ ...call, store: "omo" }, lease) },
    secrets: {
      // Never a value and never the login keychain: an item the helper cannot read takes row 8b (reads as signed out,
      // a fresh sign-in moves it aside), as it does in the login keychain.
      get: async () => {
        throw new HelperReadError("dedicated", NO_LOGIN_KEYCHAIN)
      },
      set: async () => {
        throw new HelperReadError("dedicated", NO_LOGIN_KEYCHAIN)
      },
      delete: async () => {
        throw new HelperReadError("dedicated", NO_LOGIN_KEYCHAIN)
      },
    },
    silently: (run) => run(),
    handOff: async () => false,
    noDialog: true,
  }
}

/**
 * Without a verified helper, the read is today's, except for an item the helper owns (row 9b): today's read could
 * only reach it through a dialog, so by default this answers with a notice instead. `found` is why no helper was
 * verified: a copy that failed the signature check (a dev build carries an unsigned one, #13749) is not fixed by a
 * reinstall of a healthy omo, so it gets its own notice.
 */
export async function guardHelperlessRead(
  service: string,
  account: string,
  choice: Row9bChoice = ROW_9B_DEFAULT,
  probe: MarkerProbe = probeOwnerMarker,
  found: HelperAccess["kind"] = "missing",
): Promise<void> {
  if (choice === "dialog") return
  if ((await probe(service, account)) !== "helper-owned") return
  throw new HelperMissingForOwnedItem(
    found === "invalid"
      ? "This omo's keychain helper is not signed by OmO (a dev build carries an unsigned one), and no signed copy was found on this Mac. Install omo or the OmO app on this Mac, then try again."
      : "OmO's keychain helper is missing or damaged on this Mac. Reinstall omo, then try again.",
  )
}
