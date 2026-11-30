// The SDK's access ports and its signed-in view, alone so a published type can name them without the credential
// store's implementation (omo-ai/sdk, #15641). A port names only what the SDK calls: the service-auth session and store
// satisfy them, and so does any fake with the same members.

import type { CredentialStore, Session } from "@oh-my-opencode/account-core"
import type { DeviceServiceHandoff } from "@oh-my-opencode/account-core/session"

export type SessionPort = {
  readonly accessToken: () => Promise<string>
  readonly request: (path: string, init: RequestInit) => Promise<unknown>
}

export type CredentialStorePort = {
  /**
   * This device's stored credential: its device, and for account.show the refresh state; the registered signing key is
   * lent only to the invite mint's signature (SignedIn.withSigningKey).
   */
  readonly read: CredentialStore["read"]
  /** Which store holds the credentials; account.show reports it. */
  readonly storage?: CredentialStore["storage"]
}

/** What account.signOut and account.forget change: this device's session and its credential store. */
export type AccountSessionPort = {
  readonly session: Pick<Session, "logout" | "forget" | "update" | "discard">
  readonly store: Pick<CredentialStore, "clear">
  readonly deviceService?: Pick<DeviceServiceHandoff, "forget">
}

export type AccessPorts = {
  readonly session?: SessionPort
  readonly credentialStore?: CredentialStorePort
  /** The session and store account.signOut and account.forget act on; absent, this device's CLI session. */
  readonly accountSession?: AccountSessionPort
  /** Whether this engine was launched by the desktop app, which signs in on its own and never shares this store. */
  readonly desktopLaunch?: () => boolean
}

export type SignedIn = {
  readonly device: { readonly id: string; readonly name: string }
  readonly session: SessionPort
  /** Lends this device's registered signing key (pkcs8 DER, base64) to `use` alone; nothing else here holds it. */
  readonly withSigningKey: <T>(use: (signingPrivateKey: string) => T) => T
  /**
   * Reads an error the session threw, with the root's own classes: the enroll file gets the session from here and cannot
   * test it against its copies of them.
   */
  readonly refusalOf: (error: unknown) => SessionRefusal | undefined
}

/** A caught service error as plain data; service-auth's ServiceRefusal is one. */
export type SessionRefusal = {
  readonly status: number | undefined
  readonly code: string | undefined
  readonly detail: unknown
  readonly retryAfterSeconds: number | undefined
}
