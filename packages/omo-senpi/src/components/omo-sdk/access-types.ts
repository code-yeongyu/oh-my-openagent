// The SDK's access ports and its signed-in view, alone so a published type can name them without the credential
// store's implementation (omo-ai/sdk, #15641). A port names only what the SDK calls: the service-auth session and store
// satisfy them, and so does any fake with the same members.

export type SessionPort = {
  readonly accessToken: () => Promise<string>
  readonly request: (path: string, init: RequestInit) => Promise<unknown>
}

export type CredentialStorePort = {
  readonly read: () => Promise<{ readonly device: { readonly id: string; readonly name: string } } | null>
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
}
