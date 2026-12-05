import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { clearTimeout as clearNativeTimeout, setTimeout as setNativeTimeout } from "node:timers"

import { findAvailablePort as findAvailablePortShared } from "@oh-my-opencode/utils"
import { log } from "../logger"
import { waitForServerAcceptingHttpRequests } from "./callback-readiness"

const DEFAULT_PORT = 19877
const DEFAULT_CALLBACK_PATH = "/oauth/callback"
const TIMEOUT_MS = 5 * 60 * 1000

export type OAuthCallbackResult = {
  code: string
  state: string
}

export type CallbackServer = {
  port: number
  waitForCallback: () => Promise<OAuthCallbackResult>
  close: () => Promise<void>
}

export type CallbackServerTimerHandle = ReturnType<typeof setNativeTimeout>
export type CallbackServerTimer = {
  readonly setTimeout: (callback: () => void, delayMs: number) => CallbackServerTimerHandle
  readonly clearTimeout: (handle: CallbackServerTimerHandle) => void
}

export type CallbackIssuerValidation = {
  readonly issuer: string
  readonly authorizationResponseIssParameterSupported?: boolean
}

export type CallbackServerOptions = {
  readonly timer?: CallbackServerTimer
  /** Path of the registered redirect URI; other paths answer 404. */
  readonly path?: string
  /** Bind exactly `startPort` and fail if it is taken: a registered redirect URI cannot move. */
  readonly strictPort?: boolean
  /** RFC 9207: reject a callback whose `iss` does not name the authorization server the sign-in started with. */
  readonly issuerValidation?: CallbackIssuerValidation
}

const CALLBACK_SERVER_TIMER: CallbackServerTimer = {
  setTimeout: (callback, delayMs) => setNativeTimeout(callback, delayMs),
  clearTimeout: (handle) => clearNativeTimeout(handle),
}

const SUCCESS_HTML = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>OAuth Authorized</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; display: flex; justify-content: center; align-items: center; height: 100vh; margin: 0; background: #0a0a0a; color: #fafafa; }
    .container { text-align: center; }
    h1 { font-size: 1.5rem; margin-bottom: 0.5rem; }
    p { color: #888; }
  </style>
</head>
<body>
  <div class="container">
    <h1>Authorization successful</h1>
    <p>You can close this window and return to your terminal.</p>
  </div>
</body>
</html>`

function isServerNotRunningError(error: Error): boolean {
  return "code" in error && error.code === "ERR_SERVER_NOT_RUNNING"
}

function respondPlainText(response: ServerResponse, status: number, body: string): void {
  response.statusCode = status
  response.setHeader("Content-Type", "text/plain; charset=utf-8")
  response.setHeader("X-Content-Type-Options", "nosniff")
  response.end(body)
}

function issuerRejected(url: URL, validation: CallbackIssuerValidation | undefined): boolean {
  if (!validation) return false
  const received = url.searchParams.get("iss")
  if (received === null) return validation.authorizationResponseIssParameterSupported === true
  return received !== validation.issuer
}

export async function findAvailablePort(startPort: number = DEFAULT_PORT): Promise<number> {
  return findAvailablePortShared(startPort)
}

export async function startCallbackServer(
  startPort: number = DEFAULT_PORT,
  options: CallbackServerOptions = {},
): Promise<CallbackServer> {
  const requestedPort =
    options.strictPort || startPort === 0 ? startPort : await findAvailablePort(startPort).catch(() => 0)
  const timer = options.timer ?? CALLBACK_SERVER_TIMER
  const callbackPath = options.path ?? DEFAULT_CALLBACK_PATH

  let resolveCallback: ((result: OAuthCallbackResult) => void) | null = null
  let rejectCallback: ((error: Error) => void) | null = null

  const callbackPromise = new Promise<OAuthCallbackResult>((resolve, reject) => {
    resolveCallback = resolve
    rejectCallback = reject
  })

  const timeoutId = timer.setTimeout(() => {
    rejectCallback?.(new Error("OAuth callback timed out after 5 minutes"))
    scheduleClose()
  }, TIMEOUT_MS)

  const fail = (response: ServerResponse, error: Error, body: string): void => {
    timer.clearTimeout(timeoutId)
    rejectCallback?.(error)
    respondPlainText(response, 400, body)
    timer.setTimeout(scheduleClose, 100)
  }

  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1")

    if (url.pathname !== callbackPath) {
      respondPlainText(response, 404, "Not Found")
      return
    }

    if (issuerRejected(url, options.issuerValidation)) {
      fail(
        response,
        new Error("OAuth authorization response issuer mismatch or missing issuer"),
        "Authorization failed",
      )
      return
    }

    const oauthError = url.searchParams.get("error")
    if (oauthError) {
      const description = url.searchParams.get("error_description") ?? oauthError
      fail(response, new Error(`OAuth authorization failed: ${description}`), `Authorization failed: ${description}`)
      return
    }

    const code = url.searchParams.get("code")
    const state = url.searchParams.get("state")

    if (!code || !state) {
      fail(response, new Error("OAuth callback missing code or state parameter"), "Missing code or state parameter")
      return
    }

    resolveCallback?.({ code, state })
    timer.clearTimeout(timeoutId)

    response.statusCode = 200
    response.setHeader("content-type", "text/html; charset=utf-8")
    response.end(SUCCESS_HTML)
    timer.setTimeout(scheduleClose, 100)
  })

  let closePromise: Promise<void> | null = null

  function scheduleClose(): void {
    void closeServer().catch((error) => {
      log("Failed to close OAuth callback server", error)
    })
  }

  function closeServer(): Promise<void> {
    timer.clearTimeout(timeoutId)

    if (closePromise) {
      return closePromise
    }

    if (!server.listening) {
      closePromise = Promise.resolve()
      return closePromise
    }

    closePromise = new Promise((resolve) => {
      try {
        server.close(() => {
          resolve()
        })
      } catch (error) {
        if (!(error instanceof Error) || !isServerNotRunningError(error)) {
          throw error
        }
        resolve()
      }
    })

    return closePromise
  }

  await new Promise<void>((resolve, reject) => {
    const handleError = (error: Error): void => {
      timer.clearTimeout(timeoutId)
      reject(error)
    }

    server.once("error", handleError)
    server.once("listening", () => {
      server.off("error", handleError)
      resolve()
    })
    server.listen(requestedPort, "127.0.0.1")
  })

  const address = server.address()
  const activePort = typeof address === "object" && address !== null ? address.port : requestedPort
  try {
    await waitForServerAcceptingHttpRequests(activePort)
  } catch (error) {
    await closeServer()
    throw error
  }

  return {
    port: activePort,
    waitForCallback: () => callbackPromise,
    close: closeServer,
  }
}
