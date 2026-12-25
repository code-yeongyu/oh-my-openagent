// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` hermes_cli/auth*.py device-code and
// PKCE HTTP ceremonies as distilled for the W2 auth-flow machines
// (src/features/hermes-auth-flows.ts HermesAuthTransport): device code
// request + polling, PKCE code exchange, single-use refresh. This
// module is the REAL transport the companion CLI wires in: global fetch
// with an abort timeout, failure codes network_error / http_<status> /
// malformed_response, and error text that never contains a token, a
// request body, or a response body. Construction performs no I/O.
//
// Ceremony custody: prompts go to stderr over a TTY-checked readline
// (secret answers are never echoed to stdout), tokens land behind
// file: refs under {dataDir}/hermes/secrets/ at mode 0600 (W1 secret
// store shape), and the browser opener spawns argv-only (shell:false).

import { spawn } from "node:child_process"
import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { createInterface } from "node:readline/promises"
import { join } from "node:path"
import type { HermesAuthTokenResponse, HermesAuthTransport } from "../features/hermes-auth-flows.ts"
import { parseHermesSecretRef, resolveHermesSecret, type HermesSecretStoreDeps } from "../features/hermes-secret-store.ts"

// ---------------------------------------------------------------------------
// Fetch transport
// ---------------------------------------------------------------------------

export type HermesTransportFailureCode = "network_error" | "malformed_response" | "missing_endpoint" | `http_${number}` | string

export class HermesTransportError extends Error {
  readonly code: HermesTransportFailureCode
  constructor(code: HermesTransportFailureCode, message: string) {
    super(message)
    this.name = "HermesTransportError"
    this.code = code
  }
}

export interface HermesFetchResponseLike {
  status: number
  json: () => Promise<unknown>
  text?: () => Promise<string>
}

export type HermesFetchImpl = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<HermesFetchResponseLike>

export interface HermesEndpointConfig {
  deviceCodeUrl?: string
  tokenUrl?: string
  /** OAuth user-code endpoint for usercode flows (MiniMax). Falls back to deviceCodeUrl. */
  userCodeUrl?: string
  clientId?: string
}

export interface HermesFetchTransportDeps {
  fetchImpl?: HermesFetchImpl
  timeoutMs?: number
  /** Per-profile or per-flow endpoint configuration. A missing entry refuses loudly by name. */
  endpoints?: Readonly<Record<string, HermesEndpointConfig>>
}

export type HermesJsonResult =
  | { ok: true; status: number; value: Record<string, unknown> }
  | { ok: false; code: HermesTransportFailureCode; error: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function tokenFieldsFrom(body: Record<string, unknown>): HermesAuthTokenResponse {
  const out: HermesAuthTokenResponse = {}
  if (typeof body["access_token"] === "string" && body["access_token"] !== "") out.accessToken = body["access_token"]
  if (typeof body["refresh_token"] === "string" && body["refresh_token"] !== "") out.refreshToken = body["refresh_token"]
  if (typeof body["api_key"] === "string" && body["api_key"] !== "") out.apiKey = body["api_key"]
  if (typeof body["key"] === "string" && body["key"] !== "") out.apiKey = body["key"]
  if (typeof body["expires_in"] === "number" && Number.isFinite(body["expires_in"])) out.expiresIn = body["expires_in"]
  if (typeof body["scope"] === "string" && body["scope"] !== "") out.scope = body["scope"]
  return out
}

export interface HermesFetchTransport extends HermesAuthTransport {
  requestJson(input: { url: string; body?: string; contentType?: string }): Promise<HermesJsonResult>
  refresh(input: { flowId: string; profileId: string; refreshToken: string }): Promise<HermesAuthTokenResponse>
}

const DEFAULT_TIMEOUT_MS = 30_000

/**
 * Real HermesAuthTransport over global fetch (injectable for tests)
 * with AbortSignal.timeout. Device start/poll, PKCE exchange, and
 * single-use refresh match the hermes-auth-flows.ts shapes. Failures
 * throw HermesTransportError with exact codes (network_error,
 * http_<status>, malformed_response, missing_endpoint); messages never
 * echo tokens, bodies, or URLs carrying credentials.
 */
export function createFetchTransport(deps: HermesFetchTransportDeps = {}): HermesFetchTransport {
  const fetchImpl: HermesFetchImpl =
    deps.fetchImpl ??
    (async (url, init) => {
      const response = await fetch(url, init)
      return { status: response.status, json: () => response.json(), text: () => response.text() }
    })
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const endpoints = deps.endpoints ?? {}

  const endpointFor = (flowId: string, profileId: string): HermesEndpointConfig => {
    const cfg = endpoints[flowId] ?? endpoints[profileId]
    if (cfg === undefined) {
      throw new HermesTransportError(
        "missing_endpoint",
        `hermes auth transport refused: no endpoint configured for flow ${flowId} (profile ${profileId}); set endpoints.${profileId} (deviceCodeUrl/tokenUrl/clientId) in the CLI wiring`,
      )
    }
    return cfg
  }

  const requestJson: HermesFetchTransport["requestJson"] = async ({ url, body, contentType }) => {
    let resp: HermesFetchResponseLike
    try {
      resp = await fetchImpl(url, {
        method: body !== undefined ? "POST" : "GET",
        headers: {
          Accept: "application/json",
          ...(contentType !== undefined ? { "Content-Type": contentType } : {}),
        },
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      return { ok: false, code: "network_error", error: "hermes auth transport failed: network_error" }
    }
    if (resp.status < 200 || resp.status >= 300) {
      return { ok: false, code: `http_${resp.status}`, error: `hermes auth transport failed: http_${resp.status}` }
    }
    let parsed: unknown
    try {
      parsed = await resp.json()
    } catch {
      return { ok: false, code: "malformed_response", error: "hermes auth transport failed: malformed_response" }
    }
    if (!isRecord(parsed)) {
      return { ok: false, code: "malformed_response", error: "hermes auth transport failed: malformed_response" }
    }
    return { ok: true, status: resp.status, value: parsed }
  }

  const failIf = (result: HermesJsonResult): Record<string, unknown> => {
    if (!result.ok) throw new HermesTransportError(result.code, result.error)
    return result.value
  }

  const form = (fields: Record<string, string>): string =>
    Object.entries(fields)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join("&")

  return {
    requestJson,
    async requestCode({ flowId, profileId }) {
      const cfg = endpointFor(flowId, profileId)
      const url = cfg.userCodeUrl ?? cfg.deviceCodeUrl
      if (url === undefined) {
        throw new HermesTransportError(
          "missing_endpoint",
          `hermes auth transport refused: no device/user-code endpoint configured for ${profileId}; set endpoints.${profileId}.deviceCodeUrl`,
        )
      }
      const body = failIf(
        await requestJson({
          url,
          body: form({ client_id: cfg.clientId ?? "" }),
          contentType: "application/x-www-form-urlencoded",
        }),
      )
      const str = (key: string): string | undefined => (typeof body[key] === "string" && body[key] !== "" ? body[key] : undefined)
      const interval = body["interval"]
      return {
        verificationUrl: str("verification_uri") ?? str("verification_url") ?? str("verificationUri"),
        userCode: str("user_code") ?? str("userCode"),
        deviceCode: str("device_code") ?? str("deviceCode"),
        ...(typeof interval === "number" && Number.isFinite(interval) ? { intervalSeconds: interval } : {}),
      }
    },
    async poll({ flowId, profileId }) {
      const cfg = endpointFor(flowId, profileId)
      if (cfg.tokenUrl === undefined) {
        throw new HermesTransportError(
          "missing_endpoint",
          `hermes auth transport refused: no token endpoint configured for ${profileId}; set endpoints.${profileId}.tokenUrl`,
        )
      }
      const result = await requestJson({
        url: cfg.tokenUrl,
        body: form({ grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: cfg.clientId ?? "" }),
        contentType: "application/x-www-form-urlencoded",
      })
      if (!result.ok) {
        if (result.code === "http_400" || result.code === "http_401" || result.code === "http_428") {
          return { status: "pending" as const }
        }
        return { status: "failed" as const, error: result.error }
      }
      return { status: "complete" as const, tokens: tokenFieldsFrom(result.value) }
    },
    async exchange({ flowId, profileId, code, verifier }) {
      const cfg = endpointFor(flowId, profileId)
      if (cfg.tokenUrl === undefined) {
        throw new HermesTransportError(
          "missing_endpoint",
          `hermes auth transport refused: no token endpoint configured for ${profileId}; set endpoints.${profileId}.tokenUrl`,
        )
      }
      const body = failIf(
        await requestJson({
          url: cfg.tokenUrl,
          body: form({
            grant_type: "authorization_code",
            code,
            code_verifier: verifier,
            client_id: cfg.clientId ?? "",
          }),
          contentType: "application/x-www-form-urlencoded",
        }),
      )
      return tokenFieldsFrom(body)
    },
    async refresh({ flowId, profileId, refreshToken }) {
      const cfg = endpointFor(flowId, profileId)
      if (cfg.tokenUrl === undefined) {
        throw new HermesTransportError(
          "missing_endpoint",
          `hermes auth transport refused: no token endpoint configured for ${profileId}; set endpoints.${profileId}.tokenUrl`,
        )
      }
      const body = failIf(
        await requestJson({
          url: cfg.tokenUrl,
          body: form({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: cfg.clientId ?? "" }),
          contentType: "application/x-www-form-urlencoded",
        }),
      )
      return tokenFieldsFrom(body)
    },
  }
}

// ---------------------------------------------------------------------------
// TTY prompter (stderr prompts, never echo a secret to stdout)
// ---------------------------------------------------------------------------

export interface HermesTtyPrompterDeps {
  input?: NodeJS.ReadableStream & { isTTY?: boolean }
  /** Prompt output; defaults to process.stderr. stdout is never written. */
  output?: NodeJS.WritableStream
  isTTY?: boolean
}

export interface HermesTtyPrompter {
  promptSecret: (prompt: string) => Promise<string>
  promptText: (prompt: string) => Promise<string>
  isTTY: boolean
}

export const NON_TTY_REFUSAL =
  "refused: stdin is not a TTY; secret entry requires an interactive terminal (or set the key env var and rerun with its env: ref)"

function streamIsTTY(deps: HermesTtyPrompterDeps): boolean {
  if (deps.isTTY !== undefined) return deps.isTTY
  return deps.input?.isTTY === true
}

/**
 * TTY prompter over node:readline/promises. Prompts are written to
 * stderr (or the injected output), the interface runs with terminal
 * echo disabled so answers never echo anywhere, and a non-TTY stdin
 * refuses loudly with guidance instead of reading secrets from a pipe.
 */
export function createTtyPrompter(deps: HermesTtyPrompterDeps = {}): HermesTtyPrompter {
  const input = deps.input ?? process.stdin
  const output = deps.output ?? process.stderr
  const tty = streamIsTTY({ ...deps, input })
  const ask = async (prompt: string): Promise<string> => {
    if (!tty) throw new Error(NON_TTY_REFUSAL)
    const rl = createInterface({ input, output, terminal: false })
    try {
      const answer = await rl.question(prompt)
      return answer.trim()
    } finally {
      rl.close()
    }
  }
  return {
    isTTY: tty,
    promptSecret: ask,
    promptText: ask,
  }
}

// ---------------------------------------------------------------------------
// Token store: file refs under {dataDir}/hermes/secrets/ at 0600
// ---------------------------------------------------------------------------

export interface HermesTokenStore {
  /** CLI token-store shape (hermes-auth.ts ctx.tokenStore). Returns ONLY the ref. */
  save(input: { profileId: string; secret: string }): Promise<string>
  /** Flow token-store adapter: picks the first credential field, stores it, returns the ref. */
  saveTokens(input: { flowId?: string; profileId: string; tokens: HermesAuthTokenResponse }): Promise<string>
  load(ref: string): Promise<string>
  delete(profileId: string): Promise<boolean>
  refFor(profileId: string): string
  secretPathFor(profileId: string): string
}

function sanitizeProfileSegment(profileId: string): string {
  const cleaned = profileId.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+/, "").replace(/-+$/, "")
  return cleaned === "" ? "default" : cleaned
}

function atomicWriteSecretFile(path: string, secret: string): void {
  const dir = join(path, "..")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmpPath = `${path}.tmp-${process.pid}`
  try {
    const fd = openSync(tmpPath, "w", 0o600)
    try {
      writeFileSync(fd, `${secret}\n`, "utf8")
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(tmpPath, path)
  } catch (err) {
    rmSync(tmpPath, { force: true })
    throw err
  }
}

/**
 * Token store persisting secrets as raw 0600 files under
 * {dataDir}/hermes/secrets/<profile>.secret and returning ONLY the
 * file: ref (W1 secret-store shape). Reading a token requires the ref
 * and goes through resolveHermesSecret, so desktop-reserved and
 * literal-ref refusals stay structural.
 */
export function createHermesTokenStore(dataDir: string, deps: HermesSecretStoreDeps = {}): HermesTokenStore {
  const secretsDir = join(dataDir, "hermes", "secrets")
  const pathFor = (profileId: string): string => join(secretsDir, `${sanitizeProfileSegment(profileId)}.secret`)
  const refFor = (profileId: string): string => `file:${pathFor(profileId)}`

  const save = async (input: { profileId: string; secret: string }): Promise<string> => {
    if (typeof input.secret !== "string" || input.secret.trim() === "") {
      throw new Error(`hermes token store refused: empty secret for profile ${input.profileId}; nothing was stored`)
    }
    const ref = refFor(input.profileId)
    const parsed = parseHermesSecretRef(ref)
    if (!parsed.ok) {
      throw new Error(`hermes token store refused: profile ${input.profileId} does not resolve to a valid secret ref (${parsed.code})`)
    }
    atomicWriteSecretFile(pathFor(input.profileId), input.secret)
    return ref
  }

  return {
    save,
    async saveTokens({ profileId, tokens }) {
      const secret = tokens.accessToken ?? tokens.apiKey ?? tokens.refreshToken ?? ""
      return save({ profileId, secret })
    },
    async load(ref) {
      const resolved = await resolveHermesSecret(ref, deps)
      if (!resolved.ok) throw new Error(`hermes token store refused: ${resolved.error}`)
      return resolved.value
    },
    async delete(profileId) {
      try {
        rmSync(pathFor(profileId), { force: true })
        return true
      } catch {
        return false
      }
    },
    refFor,
    secretPathFor: pathFor,
  }
}

// ---------------------------------------------------------------------------
// Browser opener (argv-only, shell:false)
// ---------------------------------------------------------------------------

export interface HermesBrowserOpenerDeps {
  platform?: NodeJS.Platform
  spawnImpl?: typeof spawn
}

export interface HermesBrowserOpener {
  open(url: string): Promise<void>
  commandFor(url: string): string[] | undefined
}

/**
 * Platform browser opener: argv arrays only (xdg-open / open /
 * cmd.exe), shell:false always. Refuses loudly when no opener exists
 * for the platform instead of falling back to a shell string.
 */
export function createBrowserOpener(deps: HermesBrowserOpenerDeps = {}): HermesBrowserOpener {
  const platform = deps.platform ?? process.platform
  const spawnImpl = deps.spawnImpl ?? spawn
  const commandFor = (url: string): string[] | undefined => {
    if (platform === "linux") return ["xdg-open", url]
    if (platform === "darwin") return ["open", url]
    if (platform === "win32") return ["cmd.exe", "/c", "start", "", url]
    return undefined
  }
  return {
    commandFor,
    async open(url) {
      let parsed: URL
      try {
        parsed = new URL(url)
      } catch {
        throw new Error("browser opener refused: URL is not a valid absolute URL")
      }
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error(`browser opener refused: protocol ${parsed.protocol} is not http/https`)
      }
      const argv = commandFor(url)
      if (argv === undefined) {
        throw new Error(
          `browser opener refused: no opener configured for platform ${platform}; open the URL manually: ${url}`,
        )
      }
      const [command, ...args] = argv as [string, ...string[]]
      await new Promise<void>((resolve, reject) => {
        const child = spawnImpl(command, args, { shell: false, stdio: "ignore" })
        child.on("error", () => {
          reject(
            new Error(
              `browser opener refused: ${command} could not be started on this host; open the URL manually: ${url}`,
            ),
          )
        })
        child.on("spawn", () => resolve())
      })
    },
  }
}
