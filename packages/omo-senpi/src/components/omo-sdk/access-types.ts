// The SDK's access ports and its signed-in view, alone so a published type can name them without the credential
// store's implementation (omo-ai/sdk, #15641). A port names only what the SDK calls: the service-auth session and store
// satisfy them, and so does any fake with the same members.

export type SessionPort = {
  readonly accessToken: () => Promise<string>
  readonly request: (path: string, init: RequestInit) => Promise<unknown>
}

export type CredentialStorePort = {
  readonly read: () => Promise<{
    readonly device: { readonly id: string; readonly name: string }
    /** This device's registered signing key, lent only to the invite mint's signature (SignedIn.withSigningKey). */
    readonly signingPrivateKey: string
  } | null>
}

export type AccessPorts = {
  readonly session?: SessionPort
  readonly credentialStore?: CredentialStorePort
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
