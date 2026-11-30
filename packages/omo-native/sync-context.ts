import { resolveMemoryRoot } from "../memory-core/src/identity/layout"
import {
  type AccountHttp,
  createAccountHttp,
  createPairingHttp,
  deviceKeyringFromMaterial,
  type PairingHttp,
} from "../memory-core/src/sync/account/index.ts"
import type { SyncPinFiles } from "../memory-core/src/sync/account/device-switch.ts"
import type { DeviceKeyring } from "../memory-core/src/sync/keyring-port"
import type { SyncOperationAuthority } from "../memory-core/src/sync/operation-authority"
import { syncRequestHeaders } from "../memory-core/src/sync/contract-version"
import { syncPinDir } from "../memory-core/src/sync/pin-dir"

import { signInHint } from "../omo-opencode/src/cli/service-auth/accounts-gate"
import {
  type CredentialStore,
  createCredentialStore,
  INTERACTIVE_READ_WAIT,
} from "../omo-opencode/src/cli/service-auth/keystore"
import { type LiveDevice, listLiveDevices } from "../omo-opencode/src/cli/service-auth/devices"
import { ApiRefusal, type Credentials, serviceOrigin, SignInError } from "../omo-opencode/src/cli/service-auth/protocol"
import { createSession } from "../omo-opencode/src/cli/service-auth/session"
import { retireSyncPinOnDiscard } from "../omo-opencode/src/cli/service-auth/sync-pin-retire"

export interface SyncContext {
  readonly account: string
  readonly serviceOrigin?: string
  readonly serviceDeviceId: string
  readonly keyring: DeviceKeyring
  readonly pinDir: string
  readonly chain: AccountHttp
  readonly pairing: PairingHttp
  /**
   * Fences every admitted effect (the pin write above all) against the credential this context was
   * built from: a logout or a different sign-in in another process retires the operation (#12303).
   */
  readonly authority: SyncOperationAuthority
  /** The account's live devices, through the same read `omo account devices` uses. */
  readonly listDevices?: () => Promise<readonly LiveDevice[]>
  /** The signed-in account's email (#13265), or undefined when the service does not say. */
  readonly accountEmail?: () => Promise<string | undefined>
  /** The pin directory's files; this device's own files under `pinDir` unless given. */
  readonly files?: SyncPinFiles
}

export interface SyncContextOptions {
  readonly env: Record<string, string | undefined>
  readonly cwd: string
  readonly store?: CredentialStore
  readonly fetch?: typeof fetch
}

const base64url = (base64: string): string => Buffer.from(base64, "base64").toString("base64url")

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * One sign-in: its device and both private keys, with the generation the store minted for them and the account it
 * names wherever the held one has them (#12945). A credential stored before generations existed has none until the
 * store's next write.
 */
const sameIdentity = (current: Credentials | null, held: Credentials): current is Credentials =>
  current !== null &&
  current.device.id === held.device.id &&
  current.signingPrivateKey === held.signingPrivateKey &&
  current.sealingPrivateKey === held.sealingPrivateKey &&
  (held.credentialGeneration === undefined || current.credentialGeneration === held.credentialGeneration) &&
  (held.accountId === undefined || current.accountId === undefined || current.accountId === held.accountId)

export async function signedInSyncContext(options: SyncContextOptions): Promise<SyncContext> {
  const api = serviceOrigin(options.env.OMO_SERVICE_API_URL ?? "https://api.omo.dev")
  const store = options.store ?? createCredentialStore(api, { wait: INTERACTIVE_READ_WAIT })
  const credentials = await store.read()
  if (credentials === null) throw new SignInError(`Not signed in. ${signInHint("first")}`)
  const pinDir = syncPinDir(resolveMemoryRoot(options.env, options.cwd))
  const session = createSession({
    api,
    store,
    log: (line) => process.stderr.write(`${line}\n`),
    beforeKeysDiscarded: retireSyncPinOnDiscard({
      pinDir: () => pinDir,
      log: (line) => process.stderr.write(`${line}\n`),
    }),
  })
  // The sign-in this context holds. A credential stored before generations existed has none until the store's next
  // write (the account write below, or a token refresh): the first one seen is taken, once, and nothing else is.
  let held = credentials
  // Set when the stored record turned out to be another sign-in that keeps this device and these keys.
  let replaced = false
  const stillHeld = (current: Credentials | null): current is Credentials => {
    if (replaced || !sameIdentity(current, held)) return false
    if (held.credentialGeneration === undefined && current.credentialGeneration !== undefined)
      held = { ...held, credentialGeneration: current.credentialGeneration }
    return true
  }
  // A request carries this sign-in's token or is not sent: a replacement's token never rides beside this keyring.
  const token = () => session.accessToken(stillHeld)
  const doFetch = options.fetch ?? fetch
  const accountNamed = (answer: unknown): string | undefined => {
    const id = isRecord(answer) && isRecord(answer["account"]) ? answer["account"]["id"] : undefined
    return typeof id === "string" && id !== "" ? id : undefined
  }
  const askedWith = await token()
  const me = await doFetch(`${api}/v1/me`, { headers: syncRequestHeaders(askedWith) })
  if (!me.ok) {
    const body: unknown = await me.json().catch(() => null)
    const code = isRecord(body) && isRecord(body["error"]) ? body["error"]["code"] : undefined
    throw new ApiRefusal(typeof code === "string" ? code : "unknown", me.status)
  }
  const account = accountNamed(await me.json())
  if (account === undefined) throw new SignInError("The service named no account for this sign-in.")
  /** The account the service names for `accessToken`, or undefined when it cannot be learned. */
  const accountOf = async (accessToken: string): Promise<string | undefined> => {
    const answer = await doFetch(`${api}/v1/me`, { headers: syncRequestHeaders(accessToken) }).catch(() => undefined)
    return answer?.ok === true ? accountNamed(await answer.json().catch(() => null)) : undefined
  }
  // From here the held sign-in is this account's: the same device and keys under another account is another sign-in,
  // also for a credential stored before accounts were recorded.
  if (held.accountId === undefined) held = { ...held, accountId: account }
  // Every credential that can earn a sync pin names its account, so discarding its keys can retire the pin (#12280).
  await session.update(async (current) => {
    if (!stillHeld(current) || current.accountId !== undefined) return
    // The stored token is not the one the account was asked with: a refresh, or a sign-in to another account that
    // keeps this device and these keys. Only the service can tell them apart, so it is asked again before this
    // record is named; an answer that is another account, or no answer, leaves the record alone and ends this context.
    if (current.accessToken !== askedWith && (await accountOf(current.accessToken)) !== account) {
      replaced = true
      return
    }
    await store.write({ ...current, accountId: account })
    // A credential stored before generations existed gets its generation from this write.
    stillHeld(await store.readAuthoritative())
  })
  const http = {
    baseUrl: api,
    token,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  }
  const retired = new AbortController()
  const authority: SyncOperationAuthority = {
    signal: retired.signal,
    admit: (dispatch) => {
      retired.signal.throwIfAborted()
      return dispatch()
    },
    boundary: async (dispatch) =>
      (
        await session.update(async (current) => {
          if (!stillHeld(current)) retired.abort(new Error("The signed-in device is no longer current."))
          retired.signal.throwIfAborted()
          // Box the value: the lock is released after the synchronous dispatch, not an in-flight request.
          return { value: dispatch() }
        })
      ).value,
  }
  return {
    account,
    serviceOrigin: api,
    serviceDeviceId: credentials.device.id,
    keyring: await deviceKeyringFromMaterial({
      signingPrivatePkcs8: base64url(credentials.signingPrivateKey),
      sealingPrivatePkcs8: base64url(credentials.sealingPrivateKey),
    }),
    pinDir,
    chain: createAccountHttp(http),
    pairing: createPairingHttp(http),
    authority,
    listDevices: () => listLiveDevices({ accessToken: token, request: session.request }),
    accountEmail: () => session.accountEmail(),
  }
}
