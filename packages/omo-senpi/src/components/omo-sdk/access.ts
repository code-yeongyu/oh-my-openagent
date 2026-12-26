import { type CredentialStore, serviceOrigin, serviceRefusal, type Session } from "@oh-my-opencode/account-core"
import type { DeviceServiceHandoff } from "@oh-my-opencode/account-core/session"
import { launchCarriedPrivateTable } from "../memory/desktop-sync/launchClassification"
import { DEFAULT_SERVICE_API } from "../memory/device-session/account-source"
import { cliCredentialStore, openCliSession } from "../memory/device-session/cli-session"
import { failure, SIGN_IN } from "./access-failure"
import type { AccessPorts, CredentialStorePort, SessionPort, SignedIn } from "./access-types"
import { ok, type OmoResult, refused } from "./result"

export type { AccessPorts, CredentialStorePort, SessionPort, SignedIn }

/** What account.signOut and account.forget change: this device's session and its credential store. */
export type AccountSessionPort = {
  readonly session: Pick<Session, "logout" | "forget" | "update" | "discard">
  readonly store: Pick<CredentialStore, "clear">
  readonly deviceService?: Pick<DeviceServiceHandoff, "forget">
}

/** What account.adopt changes: the session it adopts under and the store it writes the handed-over sign-in to. */
export type AccountAdoptPort = {
  readonly session: Pick<Session, "update" | "discard" | "clearSignedOutMarker" | "accessSnapshot">
  readonly store: Pick<CredentialStore, "write">
  readonly deviceService?: Pick<DeviceServiceHandoff, "adopt">
}

/** This device's credential store as the account calls read it: account.show reads the whole stored credential. */
export type AccountStorePort = CredentialStorePort & Pick<CredentialStore, "read" | "storage">

/**
 * The access ports as the account calls take them, kept out of the published access type: the store answers whole
 * credentials, and account.signOut and account.forget act on their own session port.
 */
export type AccountAccessPorts = Omit<AccessPorts, "credentialStore"> & {
  readonly credentialStore?: AccountStorePort
  /** The session and store account.signOut and account.forget act on; absent, this device's CLI session. */
  readonly accountSession?: AccountSessionPort
  /** The session and store account.adopt acts on; absent, this device's CLI session. */
  readonly accountAdopt?: AccountAdoptPort
}

type Env = Readonly<Record<string, string | undefined>>

export type AccountAccess = {
  readonly origin: string
  /** Why no account call may run here at all (a closed SDK, a desktop launch); undefined when one may. */
  readonly blockedReason: () => OmoResult<never> | undefined
  readonly signedIn: <T>(read: (signedIn: SignedIn) => Promise<T>) => Promise<OmoResult<T>>
  /** Aborted by `close`: every call checks it before it starts and passes it to what it waits on. */
  readonly signal: AbortSignal
  /** This device's credential store, the one every account call of this root reads. */
  readonly store: () => AccountStorePort
  readonly session: () => SessionPort
  readonly account: () => AccountSessionPort
  readonly adopt: () => AccountAdoptPort
  /**
   * Whether account() is this device's own CLI session (no port given): its sign-out and forget also hand off to the
   * engine's device service, which the account runtime file adds so the root never carries it (design amendment 36).
   */
  readonly cliAccount: boolean
  readonly close: () => void
}

const resolveOrigin = (api: string | undefined, env: Env): string =>
  serviceOrigin(api ?? env["OMO_SERVICE_API_URL"] ?? DEFAULT_SERVICE_API)

export { failure }

export function createAccountAccess(options: {
  readonly api?: string
  readonly env: Env
  readonly cwd: string
  readonly ports: AccountAccessPorts
}): AccountAccess {
  const origin = resolveOrigin(options.api, options.env)
  const lifetime = new AbortController()
  const desktopLaunch = options.ports.desktopLaunch ?? launchCarriedPrivateTable
  let cliStore: CredentialStore | undefined
  const openCliStore = (): CredentialStore => (cliStore ??= cliCredentialStore(origin))
  let cliSession: Session | undefined
  const openCli = (): Session =>
    (cliSession ??= openCliSession({
      origin,
      store: openCliStore(),
      env: options.env,
      cwd: options.cwd,
      signal: lifetime.signal,
      log: () => undefined,
    }))
  const openStore = (): AccountStorePort => options.ports.credentialStore ?? openCliStore()
  const openSession = (): SessionPort => options.ports.session ?? openCli()
  const openAccount = (): AccountSessionPort =>
    options.ports.accountSession ?? { session: openCli(), store: openCliStore() }
  const blockedReason = (): OmoResult<never> | undefined => {
    if (lifetime.signal.aborted)
      return refused("internal_error", "this SDK instance is closed", "create a new one with createOmoSdk")
    if (desktopLaunch())
      return refused(
        "desktop_sign_in",
        "a desktop launch uses the desktop app's own sign-in",
        "read the account from the desktop app",
      )
    return undefined
  }
  return {
    origin,
    blockedReason,
    async signedIn(read) {
      const blocked = blockedReason()
      if (blocked !== undefined) return blocked
      try {
        const credentials = await openStore().read()
        if (credentials === null) return refused("signed_out", "this device is not signed in", SIGN_IN)
        const device = { id: credentials.device.id, name: credentials.device.name }
        const withSigningKey = <T>(use: (signingPrivateKey: string) => T): T => use(credentials.signingPrivateKey)
        return ok(await read({ device, session: openSession(), withSigningKey, refusalOf: serviceRefusal }))
      } catch (error) {
        return failure(error)
      }
    },
    signal: lifetime.signal,
    store: openStore,
    session: openSession,
    account: openAccount,
    adopt: () => options.ports.accountAdopt ?? { session: openCli(), store: openCliStore() },
    cliAccount: options.ports.accountSession === undefined,
    close: () => lifetime.abort(),
  }
}
