// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` hermes_cli/auth*.py + anon*.py +
// agent/anthropic_credentials.py (S2-A01..A20, S2-W02 in
// .omo/plans/omo-opencode-port/research/hermes/02-providers-auth.md
// section 4). No Hermes code copied, and no client id, endpoint secret,
// or deployment secret from Hermes appears anywhere in this module.
//
// These are pure protocol step machines: no network runs in-process.
// Device/browser polling is driven by injected transport deps, token
// material crosses only into the injected token store (which returns a
// ref), and every machine result carries refs and instructions, never
// token values. The companion CLI (src/cli/hermes-auth.ts) owns any
// TTY/browser ceremony. Gemini has NO flow (S2-A20, H212): a fork must
// use its own Google client supplied by the user via secret ref, so
// the gemini entry is an honest refusal constant, not a flow.

import { createHash, randomBytes } from "node:crypto"
import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

export const HERMES_AUTH_FLOW_IDS = [
  "nous-device",
  "openrouter-pkce",
  "codex-device",
  "codex-browser-pkce",
  "qwen",
  "xai-device",
  "minimax-usercode",
  "generic-plugin-pkce",
  "nous-anon-mint",
  "nous-upgrade",
  "anthropic-hermes-pkce",
] as const

export type HermesAuthFlowId = (typeof HERMES_AUTH_FLOW_IDS)[number]

export type HermesAuthFlowKind =
  | "device"
  | "pkce"
  | "loopback-pkce"
  | "usercode"
  | "generic-pkce"
  | "anon-mint"
  | "upgrade"
  | "borrowed-cli"

export interface HermesAuthFlowStep {
  id: string
  instruction: string
}

export interface HermesAuthFlowDef {
  flowId: HermesAuthFlowId
  profileId: string
  kind: HermesAuthFlowKind
  supported: boolean
  unsupportedReason?: string
  steps: readonly HermesAuthFlowStep[]
  /** Token-store ref shape this flow persists behind (values never sit in config). */
  tokenStore: { shape: string; refKinds: readonly string[] }
  refresh: { skewSeconds: number; singleUse: boolean; strategy: string }
}

function flow(input: HermesAuthFlowDef): HermesAuthFlowDef {
  return input
}

function steps(...pairs: Array<readonly [string, string]>): HermesAuthFlowStep[] {
  return pairs.map(([id, instruction]) => ({ id, instruction }))
}

const DEVICE_TOKEN_STORE = { shape: "providers.<id>.tokens (auth store, 0600)", refKinds: ["file", "keystore"] } as const
const POOL_ROW_STORE = { shape: "credential pool row (refs only on disk)", refKinds: ["file", "keystore", "env"] } as const

export const HERMES_AUTH_FLOWS: Readonly<Record<HermesAuthFlowId, HermesAuthFlowDef>> = {
  "nous-device": flow({
    flowId: "nous-device",
    profileId: "nous",
    kind: "device",
    supported: true,
    steps: steps(
      ["request-device-code", "POST the portal device-code endpoint; print verification URL and code, never auto-open a console browser"],
      ["user-approves", "user approves in their own browser"],
      ["poll-token", "poll the token endpoint at the response interval until the grant lands"],
      ["validate-inference-jwt", "access token must be a usable inference JWT (scope present, TTL beyond the skew) else relogin error"],
      ["mint-agent-key", "mint the agent key from the invoke JWT"],
      ["store", "persist the singleton plus pool rows under lock; refresh rotates single-use"],
    ),
    tokenStore: DEVICE_TOKEN_STORE,
    refresh: { skewSeconds: 120, singleUse: true, strategy: "single-use rotation under store lock (S2-A12)" },
  }),
  "openrouter-pkce": flow({
    flowId: "openrouter-pkce",
    profileId: "openrouter",
    kind: "loopback-pkce",
    supported: true,
    steps: steps(
      ["pkce-pair", "generate S256 verifier/challenge and a CSRF nonce carried in the callback path"],
      ["browser-authorize", "open the authorize URL; loopback callback on 127.0.0.1, remote sessions paste the code"],
      ["exchange-once", "POST code + verifier to mint the user-controlled API key; a wrong callback path is never exchanged"],
      ["store-api-key-row", "store as a credential-pool api-key row via the normal add path"],
    ),
    tokenStore: POOL_ROW_STORE,
    refresh: { skewSeconds: 0, singleUse: false, strategy: "none: PKCE mints a plain API key, no refresh token exists" },
  }),
  "codex-device": flow({
    flowId: "codex-device",
    profileId: "openai-codex",
    kind: "device",
    supported: true,
    steps: steps(
      ["request-device-code", "request a device code, then print the verification URL and code"],
      ["user-approves", "user approves in their own browser"],
      ["poll-token", "poll the token endpoint until the token pair lands"],
      ["store-own-grant", "persist in this product's own auth store, never the borrowed CLI store"],
      ["refresh-rotates", "refresh rotates single-use with rotation-family detection; a reused grant is terminal"],
    ),
    tokenStore: DEVICE_TOKEN_STORE,
    refresh: { skewSeconds: 120, singleUse: true, strategy: "single-use rotation; rejected-grant fingerprinting (S2-A04)" },
  }),
  "codex-browser-pkce": flow({
    flowId: "codex-browser-pkce",
    profileId: "openai-codex",
    kind: "loopback-pkce",
    supported: true,
    steps: steps(
      ["pkce-pair", "generate S256 verifier/challenge and state"],
      ["browser-authorize", "authorize on loopback port 1455 fixed by the public client registration (300s timeout)"],
      ["fallback-to-device", "if the loopback port is busy, fall back to codex-device instead of failing"],
      ["exchange-once", "exchange code + verifier for the same credential shape with source loopback_pkce"],
    ),
    tokenStore: DEVICE_TOKEN_STORE,
    refresh: { skewSeconds: 120, singleUse: true, strategy: "same single-use rotation as codex-device" },
  }),
  qwen: flow({
    flowId: "qwen",
    profileId: "qwen-oauth",
    kind: "borrowed-cli",
    supported: false,
    unsupportedReason:
      "discontinued 2026-04-15: the borrowed qwen-cli credential file is no longer created by current qwen-cli; use an API-key provider instead (Alibaba token plan / coding plan, or Qwen Cloud). This product does not revive the borrowed-file flow.",
    steps: steps(["refused", "no Hermes login flow exists; runtime credentials were read from the borrowed CLI file, which is discontinued"]),
    tokenStore: { shape: "none (borrowed CLI file; tokens were never copied into the auth store)", refKinds: [] },
    refresh: { skewSeconds: 120, singleUse: false, strategy: "not applicable (discontinued)" },
  }),
  "xai-device": flow({
    flowId: "xai-device",
    profileId: "xai-oauth",
    kind: "device",
    supported: true,
    steps: steps(
      ["discover-oidc", "discover the OIDC endpoints and validate that infer/token hosts are genuinely xAI origins"],
      ["request-device-code", "request a device code with the product client id"],
      ["poll-token", "poll the token endpoint with the shared device poller"],
      ["store-singleton", "persist the singleton plus pool rows; refresh rotates every use"],
    ),
    tokenStore: DEVICE_TOKEN_STORE,
    refresh: { skewSeconds: 3600, singleUse: true, strategy: "single-use rotation; short JWT lifetimes make the skew large (S2-A07)" },
  }),
  "minimax-usercode": flow({
    flowId: "minimax-usercode",
    profileId: "minimax-oauth",
    kind: "usercode",
    supported: true,
    steps: steps(
      ["pkce-pair", "generate the PKCE pair plus state"],
      ["request-user-code", "request a user code; print verification URI + user code device-style"],
      ["poll-token", "poll with user_code + verifier until access, refresh, and expiry arrive"],
      ["store-with-region", "persist with the region (global vs CN) as stored state, never inferred from the token"],
    ),
    tokenStore: DEVICE_TOKEN_STORE,
    refresh: { skewSeconds: 60, singleUse: true, strategy: "single-use rotation; concurrent consumers serialize so the loser cannot quarantine the winner (S2-A09)" },
  }),
  "generic-plugin-pkce": flow({
    flowId: "generic-plugin-pkce",
    profileId: "plugin",
    kind: "generic-pkce",
    supported: true,
    steps: steps(
      ["validate-config", "HTTPS-only endpoints (HTTP only for a loopback-literal IdP); token host allowlisted against the authorize host before any request"],
      ["pkce-pair", "S256 pair with constant-time state compare"],
      ["loopback-or-paste", "RFC 8252 loopback on literal 127.0.0.1, or manual callback paste for remote sessions"],
      ["exchange-once", "exchange once; access_denied is a neutral cancellation that never disturbs existing accounts"],
      ["store-pooled-row", "the session alone never saves; the caller persists inside the profile scope"],
    ),
    tokenStore: POOL_ROW_STORE,
    refresh: { skewSeconds: 120, singleUse: true, strategy: "config token_request override or standard form POST, re-read under lock for single-use tokens" },
  }),
  "nous-anon-mint": flow({
    flowId: "nous-anon-mint",
    profileId: "nous",
    kind: "anon-mint",
    supported: true,
    steps: steps(
      ["mint-guest", "mint a guest credential via the anonymous create endpoint (deployment secret from env only, never stored in the profile)"],
      ["exchange-for-jwt", "exchange the guest credential for short-lived JWTs; re-exchange is the refresh (no refresh token)"],
      ["persist-singleton", "persist as the nous singleton with auth_method anonymous"],
      ["classify-failure", "unknown/claimed credential re-mints; a locked account never re-mints; rate limits wait"],
    ),
    tokenStore: DEVICE_TOKEN_STORE,
    refresh: { skewSeconds: 120, singleUse: false, strategy: "re-exchange the guest credential; the JWT itself carries no refresh token" },
  }),
  "nous-upgrade": flow({
    flowId: "nous-upgrade",
    profileId: "nous",
    kind: "upgrade",
    supported: true,
    steps: steps(
      ["code", "request the Nous device code (plain device-code sign-in, A02 steps)"],
      ["waiting", "wait for approval; nothing is saved before the grant completes"],
      ["completed", "on completion, hand the guest state to the real account"],
      ["cancelled-timedout-failed", "cancel, timeout, and failure each render their own copy; nothing partial is saved"],
    ),
    tokenStore: DEVICE_TOKEN_STORE,
    refresh: { skewSeconds: 120, singleUse: true, strategy: "same single-use rotation as nous-device" },
  }),
  "anthropic-hermes-pkce": flow({
    flowId: "anthropic-hermes-pkce",
    profileId: "anthropic",
    kind: "pkce",
    supported: true,
    steps: steps(
      ["pkce-pair", "generate the S256 pair under the Hermes-owned OAuth file"],
      ["browser-authorize", "authorize in the browser and receive the loopback callback"],
      ["exchange-once", "exchange once; a consumed-but-uncommitted rotation is fingerprinted so a second refresher cannot spend it twice"],
      ["store", "persist the Hermes-owned grant; borrowed CLI secrets are never copied (fingerprint only)"],
    ),
    tokenStore: DEVICE_TOKEN_STORE,
    refresh: { skewSeconds: 120, singleUse: true, strategy: "single-use rotation with a spent-rotation sidecar (S2-W02)" },
  }),
}

/** Nous upgrade renderer states (S2-A18): each state owns its chat and terminal copy in the renderer, never here. */
export const NOUS_UPGRADE_STATES = ["Code", "Waiting", "Completed", "Cancelled", "TimedOut", "Failed", "AlreadySignedIn"] as const
export type NousUpgradeState = (typeof NOUS_UPGRADE_STATES)[number]

/**
 * Gemini refusal (S2-A20 / H212): no Gemini/Google login flow ships.
 * A fork must use its own Google Cloud OAuth client supplied by the
 * user via secret ref; Nous Research's client id is never reused.
 */
export const GEMINI_FLOW_REFUSAL =
  "gemini login refused: no Gemini/Google flow ships in this product. Supply your own Google OAuth client via a secret ref (env:/file:/keystore:) and complete sign-in with that client; a bundled client id is never used."
export const HERMES_GEMINI_FLOW = { flowId: "gemini", supported: false as const, refusal: GEMINI_FLOW_REFUSAL }

export type HermesAuthFlowLookup =
  | { ok: true; flow: HermesAuthFlowDef }
  | { ok: false; code: "unsupported_flow" | "unknown_flow" | "gemini_refused"; error: string; hint: string; flowId: string }

export function getHermesAuthFlow(flowId: unknown): HermesAuthFlowLookup {
  if (typeof flowId === "string" && flowId.toLowerCase() === "gemini") {
    return { ok: false, code: "gemini_refused", error: GEMINI_FLOW_REFUSAL, hint: "Use a user-owned Google client via secret ref, or pick another provider.", flowId: "gemini" }
  }
  if (typeof flowId !== "string" || !(flowId in HERMES_AUTH_FLOWS)) {
    return { ok: false, code: "unknown_flow", error: "unknown auth flow", hint: `Pass one of: ${HERMES_AUTH_FLOW_IDS.join(", ")}.`, flowId: typeof flowId === "string" ? flowId : "" }
  }
  const flowDef = HERMES_AUTH_FLOWS[flowId as HermesAuthFlowId]
  if (!flowDef.supported) {
    return { ok: false, code: "unsupported_flow", error: flowDef.unsupportedReason ?? "flow unsupported", hint: "Pick a supported provider flow.", flowId: flowDef.flowId }
  }
  return { ok: true, flow: flowDef }
}

/** Profile id -> login flow id. The xai API-key profile and the xai-oauth registry row are distinct logins. */
export const HERMES_PROFILE_FLOW_MAP: Readonly<Record<string, HermesAuthFlowId>> = {
  nous: "nous-device",
  openrouter: "openrouter-pkce",
  "openai-codex": "codex-device",
  "xai-oauth": "xai-device",
  "minimax-oauth": "minimax-usercode",
  "qwen-oauth": "qwen",
  anthropic: "anthropic-hermes-pkce",
}

export function hermesAuthFlowForProfile(profileId: string, opts: { codexBrowser?: boolean } = {}): HermesAuthFlowId | undefined {
  if (opts.codexBrowser === true && profileId === "openai-codex") return "codex-browser-pkce"
  return HERMES_PROFILE_FLOW_MAP[profileId]
}

// ---------------------------------------------------------------------------
// PKCE + device helpers (pure)
// ---------------------------------------------------------------------------

function base64Url(bytes: Uint8Array): string {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

export interface HermesPkcePair {
  verifier: string
  challenge: string
  method: "S256"
  state: string
}

/** S256 PKCE pair. Randomness is injectable for deterministic tests; production defaults to crypto random bytes. */
export function createHermesPkcePair(random: () => Uint8Array = () => randomBytes(32)): HermesPkcePair {
  const verifierBytes = random()
  const verifier = base64Url(verifierBytes)
  const challenge = base64Url(new Uint8Array(createHash("sha256").update(verifier).digest()))
  const state = base64Url(random())
  return { verifier, challenge, method: "S256", state }
}

/** Constant-time string compare for state nonces. Lengths differing still compare against a dummy to avoid early exit shape leaks. */
export function hermesStateEquals(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8")
  const b = Buffer.from(actual, "utf8")
  const len = Math.max(a.length, b.length)
  let diff = a.length ^ b.length
  for (let i = 0; i < len; i += 1) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  }
  return diff === 0
}

export interface GenericPkceConfigInput {
  clientId?: string
  authorizeUrl?: string
  tokenUrl?: string
  redirectPort?: number
  redirectPath?: string
}

export type GenericPkceValidation =
  | { ok: true }
  | { ok: false; code: "invalid_pkce_config"; error: string; hint: string }

/**
 * Generic plugin PKCE boundary (S2-A13): HTTPS-only endpoints (HTTP
 * tolerated only for a loopback-literal IdP host), and the token host
 * must be allowlisted against the authorize host before any request.
 */
export function validateGenericPkceConfig(config: GenericPkceConfigInput): GenericPkceValidation {
  const refuse = (error: string, hint: string): GenericPkceValidation => ({ ok: false, code: "invalid_pkce_config", error, hint })
  if (typeof config.clientId !== "string" || config.clientId.trim() === "") {
    return refuse("pkce config refused: client_id required", "Declare a client_id in the plugin PKCE config.")
  }
  let authorize: URL
  let token: URL
  try {
    authorize = new URL(config.authorizeUrl ?? "")
    token = new URL(config.tokenUrl ?? "")
  } catch {
    return refuse("pkce config refused: authorize/token URLs must be absolute", "Declare absolute authorize_url and token_url values.")
  }
  const loopbackLiteral = (host: string): boolean => host === "127.0.0.1" || host === "localhost" || host === "::1"
  const schemeOk = (url: URL): boolean => url.protocol === "https:" || (url.protocol === "http:" && loopbackLiteral(url.hostname))
  if (!schemeOk(authorize) || !schemeOk(token)) {
    return refuse("pkce config refused: endpoints must be HTTPS (HTTP only for a loopback-literal IdP)", "Use https authorize/token URLs.")
  }
  if (token.hostname !== authorize.hostname) {
    return refuse("pkce config refused: token host is not allowlisted against the authorize host", "Point token_url at the authorize host (or an explicitly allowlisted sibling).")
  }
  return { ok: true }
}

/** Refresh-due check against a flow's skew (S2-A constants: generic/Codex/Qwen 120s, xAI 3600s, MiniMax 60s). */
export function hermesRefreshDue(flowId: HermesAuthFlowId, expiresAtMs: number, nowMs: number): boolean {
  const def = HERMES_AUTH_FLOWS[flowId]
  if (def === undefined || !def.supported) return false
  return expiresAtMs - nowMs <= def.refresh.skewSeconds * 1000
}

// ---------------------------------------------------------------------------
// Nous anon mint failure algebra (S2-A16)
// ---------------------------------------------------------------------------

export type AnonMintFailure =
  | { kind: "remint"; reason: string }
  | { kind: "dead"; reason: string }
  | { kind: "wait"; reason: string }
  | { kind: "unavailable"; reason: string }

/**
 * Failure algebra for the anon mint/exchange (S2-A16): 404
 * unknown_token / 401 means reaped-or-claimed, so re-mint; 403
 * account_locked is dead and never re-mints; rate limits wait.
 * Pure classification over status + machine code; no values echoed.
 */
export function classifyNousAnonMintFailure(status: number, code?: string): AnonMintFailure {
  const machine = (code ?? "").toLowerCase()
  if (status === 403 && (machine.includes("lock") || machine.includes("account_locked"))) {
    return { kind: "dead", reason: "account locked; re-minting refused" }
  }
  if (status === 404 || status === 401 || machine.includes("unknown_token")) {
    return { kind: "remint", reason: "guest credential reaped or claimed; re-mint once" }
  }
  if (status === 429) {
    return { kind: "wait", reason: "rate limited; wait for Retry-After before retrying" }
  }
  return { kind: "unavailable", reason: "anonymous guests unavailable; fail closed" }
}

/** Anon JWT expiry from an exchange response: expires_in seconds (or unix-ms normalized) -> absolute expiry ms, undefined when absent. */
export function nousAnonTokenExpiryMs(nowMs: number, expiresIn: unknown): number | undefined {
  if (typeof expiresIn !== "number" || !Number.isFinite(expiresIn) || expiresIn <= 0) return undefined
  // Unix-ms timestamps are far larger than any plausible TTL in seconds.
  if (expiresIn > 10_000_000_000) return expiresIn
  return nowMs + expiresIn * 1000
}

// ---------------------------------------------------------------------------
// Step machine runner (injected transport + token store)
// ---------------------------------------------------------------------------

export interface HermesAuthTokenResponse {
  accessToken?: string
  refreshToken?: string
  apiKey?: string
  expiresIn?: number
  scope?: string
}

export interface HermesAuthTransport {
  /** Device/user-code flows: request the code material to print. */
  requestCode?: (input: { flowId: HermesAuthFlowId; profileId: string }) => Promise<{ verificationUrl?: string; userCode?: string; deviceCode?: string; intervalSeconds?: number }>
  /** One poll step. "pending" keeps the machine waiting; the caller owns pacing (no timers here). */
  poll?: (input: { flowId: HermesAuthFlowId; profileId: string }) => Promise<{ status: "pending" } | { status: "complete"; tokens: HermesAuthTokenResponse } | { status: "failed"; error: string }>
  /** PKCE exchange flows: trade code + verifier for tokens. */
  exchange?: (input: { flowId: HermesAuthFlowId; profileId: string; code: string; verifier: string }) => Promise<HermesAuthTokenResponse>
  /** Anon mint flows: mint + exchange in one injected call. */
  mintAnon?: (input: { profileId: string }) => Promise<HermesAuthTokenResponse & { expiresAtMs?: number }>
}

export interface HermesAuthTokenStore {
  /** Persists tokens and returns the ref the machine may surface. Values never appear in machine results. */
  save: (input: { flowId: HermesAuthFlowId; profileId: string; tokens: HermesAuthTokenResponse }) => Promise<string> | string
}

export interface HermesAuthFlowSession {
  flowId: HermesAuthFlowId
  profileId: string
  stepIndex: number
  state: "awaiting-user" | "polling" | "complete" | "failed" | "expired"
  verificationUrl?: string
  userCode?: string
  expiresAtMs?: number
}

export type HermesAuthFlowResult =
  | { ok: true; flow: HermesAuthFlowDef; session: HermesAuthFlowSession; instruction: string; tokenRef?: string }
  | { ok: false; code: "unsupported_flow" | "unknown_flow" | "gemini_refused" | "no_transport" | "transport_failed" | "expired"; error: string; hint: string; flowId: string }

function hasAnyTokenValue(tokens: HermesAuthTokenResponse): boolean {
  return (
    (typeof tokens.accessToken === "string" && tokens.accessToken !== "") ||
    (typeof tokens.refreshToken === "string" && tokens.refreshToken !== "") ||
    (typeof tokens.apiKey === "string" && tokens.apiKey !== "")
  )
}

/**
 * Starts a flow: validates support first (qwen/gemini refuse before
 * any transport call), then requests code material through the
 * injected transport for device-style flows.
 */
export async function startHermesAuthFlow(
  flowId: string,
  deps: { transport?: HermesAuthTransport; profileId?: string; nowMs?: () => number } = {},
): Promise<HermesAuthFlowResult> {
  const lookup = getHermesAuthFlow(flowId)
  if (!lookup.ok) return lookup
  const def = lookup.flow
  const profileId = deps.profileId ?? def.profileId
  const needsCodeStep = def.kind === "device" || def.kind === "usercode" || def.kind === "upgrade"
  const session: HermesAuthFlowSession = {
    flowId: def.flowId,
    profileId,
    stepIndex: 0,
    state: needsCodeStep ? "awaiting-user" : "polling",
  }
  if (needsCodeStep) {
    if (deps.transport?.requestCode === undefined) {
      return { ok: false, code: "no_transport", error: `${def.flowId} login refused: no transport configured`, hint: "Wire a transport dep (the CLI owns the TTY/browser ceremony); nothing was requested.", flowId: def.flowId }
    }
    try {
      const code = await deps.transport.requestCode({ flowId: def.flowId, profileId })
      if (code.verificationUrl !== undefined) session.verificationUrl = code.verificationUrl
      if (code.userCode !== undefined) session.userCode = code.userCode
    } catch {
      return { ok: false, code: "transport_failed", error: `${def.flowId} login refused: code request failed`, hint: "Retry the login; no credential was stored.", flowId: def.flowId }
    }
  }
  const step = def.steps[session.stepIndex]
  return { ok: true, flow: def, session, instruction: step?.instruction ?? "" }
}

/**
 * Advances a flow by one poll/exchange step through injected deps.
 * Token values go only to the injected store; the result carries the
 * returned ref. An expired anon session refuses honestly (re-mint)
 * instead of polling a dead guest credential.
 */
export async function advanceHermesAuthFlow(
  session: HermesAuthFlowSession,
  deps: { transport?: HermesAuthTransport; tokenStore?: HermesAuthTokenStore; nowMs?: () => number; code?: string; verifier?: string } = {},
): Promise<HermesAuthFlowResult> {
  const lookup = getHermesAuthFlow(session.flowId)
  if (!lookup.ok) return lookup
  const def = lookup.flow
  const now = deps.nowMs ?? Date.now
  if (session.expiresAtMs !== undefined && now() > session.expiresAtMs) {
    return { ok: false, code: "expired", error: `${def.flowId} session expired`, hint: "Start the flow again (anon guests re-mint; device codes expire).", flowId: def.flowId }
  }
  if (deps.tokenStore === undefined) {
    return { ok: false, code: "no_transport", error: `${def.flowId} login refused: no token store configured`, hint: "Inject a token store dep; tokens are never held in session state.", flowId: def.flowId }
  }
  let tokens: HermesAuthTokenResponse | undefined
  try {
    if (def.kind === "anon-mint") {
      if (deps.transport?.mintAnon === undefined) return { ok: false, code: "no_transport", error: "nous-anon-mint refused: no transport configured", hint: "Wire a transport dep; nothing was minted.", flowId: def.flowId }
      const minted = await deps.transport.mintAnon({ profileId: session.profileId })
      tokens = minted
      session.expiresAtMs = minted.expiresAtMs ?? nousAnonTokenExpiryMs(now(), minted.expiresIn) ?? session.expiresAtMs
    } else if (def.kind === "device" || def.kind === "usercode" || def.kind === "upgrade") {
      if (deps.transport?.poll === undefined) return { ok: false, code: "no_transport", error: `${def.flowId} login refused: no transport configured`, hint: "Wire a transport dep; nothing was polled.", flowId: def.flowId }
      const polled = await deps.transport.poll({ flowId: def.flowId, profileId: session.profileId })
      if (polled.status === "pending") {
        session.state = "polling"
        return { ok: true, flow: def, session, instruction: "waiting for user approval; poll again (pacing is the caller's, no timers run here)" }
      }
      if (polled.status === "failed") {
        session.state = "failed"
        return { ok: false, code: "transport_failed", error: `${def.flowId} login failed`, hint: "Start the flow again; no credential was stored.", flowId: def.flowId }
      }
      tokens = polled.tokens
    } else {
      if (deps.transport?.exchange === undefined || deps.code === undefined || deps.verifier === undefined) {
        return { ok: false, code: "no_transport", error: `${def.flowId} login refused: exchange transport, code, and verifier are required`, hint: "Complete the browser/paste step, then exchange exactly once.", flowId: def.flowId }
      }
      tokens = await deps.transport.exchange({ flowId: def.flowId, profileId: session.profileId, code: deps.code, verifier: deps.verifier })
    }
  } catch {
    return { ok: false, code: "transport_failed", error: `${def.flowId} login failed`, hint: "Retry the flow; no credential was stored.", flowId: def.flowId }
  }
  if (tokens === undefined || !hasAnyTokenValue(tokens)) {
    return { ok: false, code: "transport_failed", error: `${def.flowId} login refused: transport returned no credential`, hint: "Tokens must arrive through the transport into the token store, never through session state.", flowId: def.flowId }
  }
  const tokenRef = await deps.tokenStore.save({ flowId: def.flowId, profileId: session.profileId, tokens })
  session.state = "complete"
  session.stepIndex = def.steps.length - 1
  return { ok: true, flow: def, session, instruction: "login complete; credential stored behind its ref", tokenRef }
}

export function parseHermesAuthFlowsConfig(input: unknown): Record<string, unknown> {
  if (input !== null && typeof input === "object" && !Array.isArray(input)) {
    return input as Record<string, unknown>
  }
  return {}
}

/**
 * hermes-auth-flows microlith (services-only, zero tools this wave).
 * Provides `hermes-auth-flows`: flow definitions, PKCE helpers, and
 * the step-machine runner over injected transport/store deps.
 */
export function createHermesAuthFlowsFeature(): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-auth-flows",
    apiVersion: 1,
    provides: ["hermes-auth-flows"],
    configSchema: { parse: parseHermesAuthFlowsConfig },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service = {
        flows: HERMES_AUTH_FLOWS,
        flowIds: [...HERMES_AUTH_FLOW_IDS],
        getFlow: (flowId: unknown) => getHermesAuthFlow(flowId),
        flowForProfile: (profileId: string, opts?: { codexBrowser?: boolean }) => hermesAuthFlowForProfile(profileId, opts ?? {}),
        profileFlowMap: HERMES_PROFILE_FLOW_MAP,
        geminiFlow: HERMES_GEMINI_FLOW,
        nousUpgradeStates: [...NOUS_UPGRADE_STATES],
        createPkcePair: () => createHermesPkcePair(),
        stateEquals: hermesStateEquals,
        validateGenericPkceConfig,
        refreshDue: hermesRefreshDue,
        classifyAnonMintFailure: classifyNousAnonMintFailure,
        anonTokenExpiryMs: nousAnonTokenExpiryMs,
        start: (flowId: string, deps?: Parameters<typeof startHermesAuthFlow>[1]) => startHermesAuthFlow(flowId, deps ?? {}),
        advance: (session: HermesAuthFlowSession, deps?: Parameters<typeof advanceHermesAuthFlow>[1]) => advanceHermesAuthFlow(session, deps ?? {}),
      }
      ctx.services.set("hermes-auth-flows", service)
      ctx.log("hermes-auth-flows ready", { flows: HERMES_AUTH_FLOW_IDS.length })
      return {}
    },
  })
}
