import { spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { type CallbackIssuerValidation, startCallbackServer } from "./callback-server"

export class McpOAuthPkceUnsupportedError extends Error {
  constructor(readonly issuer: string) {
    super(
      `OAuth authorization server ${issuer} does not advertise PKCE S256 (code_challenge_methods_supported); refusing to authorize without proof-key protection`,
    )
    this.name = "McpOAuthPkceUnsupportedError"
  }
}

/** The MCP authorization spec requires refusing servers that do not advertise S256, including by omission. */
export function assertPkceS256Supported(metadata: {
  issuer: string
  codeChallengeMethodsSupported?: readonly string[]
}): void {
  if (!metadata.codeChallengeMethodsSupported?.includes("S256")) {
    throw new McpOAuthPkceUnsupportedError(metadata.issuer)
  }
}

export function generateCodeVerifier(): string {
  return randomBytes(32).toString("base64url")
}

export function generateCodeChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url")
}

export function buildAuthorizationUrl(
  authorizationEndpoint: string,
  options: {
    clientId: string
    redirectUri: string
    codeChallenge: string
    state: string
    scopes?: string[]
    resource?: string
    prompt?: string
  },
): string {
  const url = new URL(authorizationEndpoint)
  url.searchParams.set("response_type", "code")
  url.searchParams.set("client_id", options.clientId)
  url.searchParams.set("redirect_uri", options.redirectUri)
  url.searchParams.set("code_challenge", options.codeChallenge)
  url.searchParams.set("code_challenge_method", "S256")
  url.searchParams.set("state", options.state)
  if (options.scopes && options.scopes.length > 0) {
    url.searchParams.set("scope", options.scopes.join(" "))
  }
  if (options.resource) {
    url.searchParams.set("resource", options.resource)
  }
  if (options.prompt) {
    url.searchParams.set("prompt", options.prompt)
  }
  return url.toString()
}

function openBrowser(url: string): void {
  const platform = process.platform
  let command: string
  let args: string[]

  if (platform === "darwin") {
    command = "open"
    args = [url]
  } else if (platform === "win32") {
    command = "explorer"
    args = [url]
  } else {
    command = "xdg-open"
    args = [url]
  }

  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true, windowsHide: true })
    child.on("error", () => {})
    child.unref()
  } catch (error) {
    if (!(error instanceof Error)) throw error
  }
}

export async function runAuthorizationCodeRedirect(
  options: CallbackIssuerValidation & {
    authorizationEndpoint: string
    callbackPort: number
    clientId: string
    redirectUri: string
    scopes?: string[]
    resource?: string
    prompt?: string
    openBrowser?: (url: string) => void
  },
): Promise<{ code: string; verifier: string }> {
  const verifier = generateCodeVerifier()
  const challenge = generateCodeChallenge(verifier)
  const state = randomBytes(16).toString("hex")

  const authorizationUrl = buildAuthorizationUrl(options.authorizationEndpoint, {
    clientId: options.clientId,
    redirectUri: options.redirectUri,
    codeChallenge: challenge,
    state,
    scopes: options.scopes,
    resource: options.resource,
    prompt: options.prompt,
  })

  const callbackServer = await startCallbackServer(options.callbackPort, {
    path: new URL(options.redirectUri).pathname,
    strictPort: true,
    issuerValidation: {
      issuer: options.issuer,
      ...(options.authorizationResponseIssParameterSupported === undefined
        ? {}
        : { authorizationResponseIssParameterSupported: options.authorizationResponseIssParameterSupported }),
    },
  })
  let result: { code: string; state: string }
  try {
    ;(options.openBrowser ?? openBrowser)(authorizationUrl)
    result = await callbackServer.waitForCallback()
  } finally {
    await callbackServer.close()
  }
  if (result.state !== state) {
    throw new Error("OAuth state mismatch")
  }

  return { code: result.code, verifier }
}
