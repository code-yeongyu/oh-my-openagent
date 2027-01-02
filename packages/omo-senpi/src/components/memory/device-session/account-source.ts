// The signed-in device as memory sync sees it: the service origin, the account its sync records
// are bound to, the key pair it registered at sign-in, and a bearer token that refreshes. A host
// supplies one DeviceAccountSource; everything after it is the same code for the TUI, the CLI and
// the desktop. Private keys stay in the credential store and reach only the keyring built from them.

import {
  CredentialIdentityChanged,
  type Credentials,
  createCredentialStore,
  type CredentialStore,
  createSession,
  currentServiceDevice,
  retireSyncPinOnDiscard,
  KeychainApprovalPendingError,
  quietNotice,
  serviceOrigin,
  SessionEnded,
  signInHint,
  SignInError,
} from "@oh-my-opencode/account-core"
import { randomUUID } from "node:crypto"
import type { HeldDeviceCredential } from "@oh-my-opencode/device-service-core"
import { syncRequestHeaders } from "@oh-my-opencode/memory-core/sync-capabilities"
import { deviceKeyringFromMaterial } from "@oh-my-opencode/memory-core/sync-account-ports"
import { cliAccountOperation, scopedCliKeyring } from "./cli-account-operation"

import type { DeviceKeyMaterial, DeviceKeyring } from "@oh-my-opencode/memory-core/keyring"
import type {
  DesktopSyncDescriptor,
  SyncOperationAuthority,
  DesktopSyncOperation,
  DesktopSyncAccount,
} from "@oh-my-opencode/memory-core/sync-engine"

import { SyncConfigError } from "../sync-config-error"
import { SyncSessionDeferredError } from "../sync-session-deferred"

export type KeyringFactory = (material: DeviceKeyMaterial) => Promise<DeviceKeyring>

/**
 * This machine's device service as the memory device session reaches it (design D r9 section 3, r7 N8r): `readopt`
 * re-sends device.adopt from the credential this session already read for its own sync work, only while the service
 * reports no adopted device, and answers whether a running service handled it (adopted, or already adopted); false
 * means no service was running, so the next resolve checks again. `forget` runs when the service ends this sign-in.
 * Neither reads the credential store.
 */
export interface HeldCredentialRelay {
  readonly readopt: (credential: HeldDeviceCredential) => Promise<boolean>
  readonly forget: () => Promise<void>
}

export interface CliDeviceAccount {
  readonly kind: "cli"
  readonly descriptor: DesktopSyncDescriptor
  readonly signal: AbortSignal
  boundary<T>(dispatch: () => T): Promise<T>
  forOperation(authority: SyncOperationAuthority): Promise<DesktopSyncOperation>
  readonly api: string
  readonly accountId: string
  readonly serviceDeviceId: string
  readonly keyring: (build: KeyringFactory) => Promise<DeviceKeyring>
  readonly accessToken: () => Promise<string>
  /** True once the device's credentials are gone (signed out, or the service revoked the device). */
  readonly signedOut: () => Promise<boolean>
  readonly isCurrent: () => Promise<boolean>
}

export type {
  DesktopSyncDescriptor,
  SyncDevice,
  SyncOperationAuthority,
  DesktopSyncOperation,
  DesktopSyncAccount,
} from "@oh-my-opencode/memory-core/sync-engine"

/** A desktop host whose private sync channel is missing or refused: sync stays idle and diagnosable, never the CLI. */
export interface DesktopSyncUnavailable {
  readonly kind: "unavailable"
  readonly reason: "private_channel_unavailable" | "port_absent" | "selection_failed" | "host_bootstrap_absent"
}

export type DeviceAccount = CliDeviceAccount | DesktopSyncAccount | DesktopSyncUnavailable
export type DeviceAccountSource = () => Promise<DeviceAccount | null>

export const DEFAULT_SERVICE_API = "https://api.omo.dev"

const base64url = (base64: string): string => Buffer.from(base64, "base64").toString("base64url")

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** A non-2xx account read, carrying its status so a 401 is told apart from a passing failure. */
class AccountReadRefused extends Error {
  constructor(
    readonly status: number,
    what: string,
  ) {
    super(`memory sync: the ${what} read failed (${status})`)
    this.name = "AccountReadRefused"
  }
}

async function accountIdOf(api: string, token: string, doFetch: typeof fetch): Promise<string> {
  const response = await doFetch(`${api}/v1/me`, { headers: syncRequestHeaders(token) })
  if (!response.ok) throw new AccountReadRefused(response.status, "account")
  const body: unknown = await response.json()
  const account = isRecord(body) ? body["account"] : undefined
  const id = isRecord(account) ? account["id"] : undefined
  if (typeof id !== "string" || id === "") throw new Error("memory sync: the account read named no account")
  return id
}

/** The service device this token authenticates: the one row the device list marks current. */
async function currentDeviceOf(api: string, token: string, doFetch: typeof fetch): Promise<string | null> {
  const response = await doFetch(`${api}/v1/devices`, { headers: syncRequestHeaders(token) })
  if (!response.ok) throw new AccountReadRefused(response.status, "device")
  return currentServiceDevice(await response.json())
}

const sameKeys = (a: Credentials, b: Credentials): boolean =>
  a.device.id === b.device.id &&
  a.signingPrivateKey === b.signingPrivateKey &&
  a.sealingPrivateKey === b.sealingPrivateKey

export function createCliAccountSource(options: {
  readonly api?: string
  readonly env?: Record<string, string | undefined>
  readonly store?: CredentialStore
  readonly fetch?: typeof fetch
  readonly home?: string
  /** This host's trust-pin directory: a pin is retired when the keys that earned it are discarded (#12280); absent, none is. */
  readonly pinDir?: string
  /** The host's logger: one warning per pin a discard could not retire. */
  readonly logger?: { warn(line: string): void }
  /** This machine's device service; absent, it is never told anything. */
  readonly relay?: HeldCredentialRelay
}): () => Promise<CliDeviceAccount | null> {
  const configured = options.api === undefined ? options.env?.OMO_SERVICE_API_URL : undefined
  let api: string
  try {
    api = serviceOrigin(options.api ?? configured ?? DEFAULT_SERVICE_API)
  } catch (error) {
    if (configured !== undefined) throw new SyncConfigError("OMO_SERVICE_API_URL", error)
    throw error
  }
  const doFetch = options.fetch ?? fetch
  const pinDir = options.pinDir
  const beforeKeysDiscarded =
    pinDir === undefined
      ? async () => undefined
      : retireSyncPinOnDiscard({ pinDir: () => pinDir, log: (line) => options.logger?.warn(line) })
  let active: { readonly generation: string; readonly abort: AbortController } | undefined
  const relay = options.relay
  const relayFailed =
    (what: string) =>
    (error: unknown): void => {
      options.logger?.warn(
        `memory sync: the device service ${what} failed (${error instanceof Error ? error.message : String(error)})`,
      )
    }
  // The generation whose credential was last offered to the device service: one re-adopt per sign-in, not per resolve.
  let offered: string | undefined
  // #18141: the stored sign-in the service refused even after one refresh, keyed by its tokens.
  // While the stored sign-in is that one, resolve asks the service nothing and says nothing more;
  // a new sign-in carries different tokens and resolves normally, without a restart.
  let endedSignIn: string | undefined
  const signInKey = (current: Credentials): string =>
    [current.credentialGeneration ?? "", current.device.id, current.accessToken, current.refreshToken].join("\u0000")
  // A keychain waiting for its approval dialog is not a signed-out device: sync defers this pass and retries.
  return async () => {
    try {
      return await resolve()
    } catch (error) {
      if (error instanceof KeychainApprovalPendingError) throw new SyncSessionDeferredError(error.message, error)
      throw error
    }
  }
  async function resolve(): Promise<CliDeviceAccount | null> {
    let store: CredentialStore
    let credentials: Credentials | null
    try {
      // A host runs under a TUI: the CLI's keyring-fallback notice must not write over it, and the fallback is
      // the same libsecret path the CLI uses (#10658 review).
      store =
        options.store ??
        createCredentialStore(api, {
          notice: quietNotice,
          ...(options.home === undefined ? {} : { home: options.home }),
        })
      credentials = await store.read()
    } catch (error) {
      if (error instanceof KeychainApprovalPendingError) throw error
      // A host with no usable OS credential store (plain Node, a locked or absent keyring) cannot be
      // signed in; that is the signed-out state, not a sync failure on every session bind.
      if (error instanceof SignInError) return null
      throw error
    }
    if (credentials === null) {
      active?.abort.abort()
      active = undefined
      return null
    }
    const session = createSession({
      api,
      store,
      ...(options.home === undefined ? {} : { home: options.home }),
      beforeKeysDiscarded,
      log: (line) => options.logger?.warn(line),
      // A sign-in the service ends on refresh is a local end of the sign-in: the device service forgets the device.
      ...(relay === undefined
        ? {}
        : {
            deviceService: { adopt: async () => undefined, forget: () => relay.forget().catch(relayFailed("forget")) },
          }),
    })
    // One credential transaction captures a concrete generation before the first token or identity await: a legacy
    // credential is stamped and re-read under the lock, so an absent generation is never a wildcard afterwards.
    const initial = await session.update(async (current) => {
      if (current === null || current.credentialGeneration !== undefined) return current
      await store.write({ ...current, credentialGeneration: randomUUID() })
      return store.readAuthoritative()
    })
    if (initial === null || initial.credentialGeneration === undefined) return null
    const generation = initial.credentialGeneration
    const sameGeneration = (current: Credentials): boolean =>
      sameKeys(current, initial) && current.credentialGeneration === generation
    if (endedSignIn !== undefined && endedSignIn === signInKey(initial)) return null
    const readAccount = async (token: string): Promise<string | null> => {
      const account = await accountIdOf(api, token, doFetch)
      // The token must authenticate the captured device; another generation's reply is discarded, never persisted.
      return (await currentDeviceOf(api, token, doFetch)) === initial.device.id ? account : null
    }
    // #18141: a 401 is a definite answer for this token, so it is answered by ONE refresh. A new
    // token refused as well, a refresh the service ends, or no new token at all ends the sign-in:
    // one line for the person, then nothing is asked until the stored sign-in changes. A failure
    // that can pass (no network, 5xx, 429) keeps throwing into the caller's growing pause.
    const endSignIn = async (): Promise<null> => {
      const stored = await session.update(async (current) =>
        current !== null && sameGeneration(current) ? current : null,
      )
      if (stored !== null) endedSignIn = signInKey(stored)
      active?.abort.abort()
      active = undefined
      options.logger?.warn(
        `memory sync: the account service refused this sign-in, so memory sync is off. ${signInHint("again")}`,
      )
      return null
    }
    let accountId: string
    try {
      const token = await session.accessToken(sameGeneration)
      try {
        const read = await readAccount(token)
        if (read === null) return null
        accountId = read
      } catch (error) {
        if (!(error instanceof AccountReadRefused) || error.status !== 401) throw error
        let refreshed: string
        try {
          refreshed = await session.refreshAccessToken(sameGeneration, token)
        } catch (refreshError) {
          if (refreshError instanceof SessionEnded) return endSignIn()
          throw refreshError
        }
        if (refreshed === token) return endSignIn()
        try {
          const read = await readAccount(refreshed)
          if (read === null) return null
          accountId = read
        } catch (retryError) {
          if (retryError instanceof AccountReadRefused && retryError.status === 401) return endSignIn()
          throw retryError
        }
      }
    } catch (error) {
      if (error instanceof CredentialIdentityChanged) return null
      if (error instanceof SessionEnded) return endSignIn()
      throw error
    }
    credentials = await session.update(async (current) => {
      if (current === null || !sameGeneration(current)) return null
      if (current.accountId === accountId) return current
      if (current.accountId !== undefined) return null
      await store.write({ ...current, accountId })
      return store.readAuthoritative()
    })
    if (credentials === null || credentials.credentialGeneration !== generation || credentials.accountId !== accountId)
      return null
    const captured = credentials
    // A refusal aborts only the operations that saw it: a capture that re-reads the same generation and keys under the
    // lock gets a live controller, so one transiently empty read never leaves sync off until restart (#11812).
    if (active?.generation !== generation || active.abort.signal.aborted) {
      active?.abort.abort()
      active = { generation, abort: new AbortController() }
    }
    const abort = active.abort
    // The re-adopt hands over `captured`: the credential this session already read and verified above for sync's own
    // work. There is no second store read and no unseal for relay. No-holder clause (design D r9 section 3): this
    // session is omo's only holder. If no omo process holds the credential in memory (no engine with memory sync
    // running), an omo-only machine stays not_adopted until one does. Nothing prompts and nothing reads the store for relay.
    // Marked offered only once a running service handled it: no service yet, or a failure (a refusal, a dropped
    // connection), is retried on the next resolve, the session's own cadence; a failure is logged, never thrown.
    if (relay !== undefined && offered !== generation) {
      try {
        const handled = await relay.readopt({
          device: { id: captured.device.id, name: captured.device.name },
          account: accountId,
          signingPrivateKey: captured.signingPrivateKey,
          sealingPrivateKey: captured.sealingPrivateKey,
        })
        if (handled) offered = generation
      } catch (error) {
        relayFailed("re-adopt")(error)
      }
    }
    const sameCaptured = (current: Credentials | null): boolean =>
      current !== null &&
      current.accountId === accountId &&
      current.credentialGeneration === generation &&
      sameKeys(current, captured)
    // #13739: one transiently empty read is read again under the same lock before the capture is retired; a cleared
    // store (a real sign-out) reads empty twice and still ends sync.
    const confirmed = async (stored: Credentials | null): Promise<Credentials | null> =>
      stored ?? (await store.readAuthoritative())
    const isCurrent = async (): Promise<boolean> => {
      if (abort.signal.aborted) return false
      const current = await session.update(confirmed)
      const same = sameCaptured(current)
      if (!same) abort.abort()
      return same && !abort.signal.aborted
    }
    const boundary = async <T>(dispatch: () => T): Promise<T> => {
      const result = await session.update(async (stored) => {
        const current = await confirmed(stored)
        if (abort.signal.aborted || !sameCaptured(current)) {
          abort.abort()
          throw new Error("The CLI sync account is no longer current.")
        }
        // Box the return value: release the lock after dispatch itself, not an in-flight request.
        return { value: dispatch() }
      })
      return result.value
    }
    const check = async () => {
      if (!(await isCurrent())) throw new Error("The CLI sync account is no longer current.")
    }
    const accessToken = async () => {
      await check()
      let token: string
      try {
        token = await session.accessToken(sameCaptured)
      } catch (error) {
        if (error instanceof CredentialIdentityChanged) abort.abort()
        throw error
      }
      await check()
      return token
    }
    const material = {
      signingPrivatePkcs8: base64url(captured.signingPrivateKey),
      sealingPrivatePkcs8: base64url(captured.sealingPrivateKey),
    }
    const raw = await deviceKeyringFromMaterial(material)
    await check()
    const descriptor: DesktopSyncDescriptor = {
      genesis: "unsupported",
      phraseGenesis: "unsupported",
      rpId: null,
      userName: null,
      serviceOrigin: api,
      accountId,
      serviceDeviceId: captured.device.id,
      syncPrincipalId: raw.principal().id,
      publicKeys: raw.publicKeys(),
      generation,
      incarnation: "cli",
    }
    const authority: SyncOperationAuthority = {
      signal: abort.signal,
      admit: (effect) => {
        abort.signal.throwIfAborted()
        return effect()
      },
    }
    return {
      kind: "cli",
      descriptor,
      signal: abort.signal,
      boundary,
      forOperation: (owner) =>
        cliAccountOperation(
          { descriptor, lifetime: abort.signal, isCurrent, boundary, accessToken, keyring: raw, fetch: doFetch },
          owner,
        ),
      api,
      accountId,
      serviceDeviceId: captured.device.id,
      keyring: async (build) => {
        await check()
        const keyring = await build(material)
        await check()
        return scopedCliKeyring(keyring, check, authority, boundary)
      },
      accessToken,
      isCurrent,
      signedOut: async () => {
        try {
          return (await store.read()) === null
        } catch (error) {
          if (error instanceof KeychainApprovalPendingError) return false
          throw error
        }
      },
    }
  }
}
