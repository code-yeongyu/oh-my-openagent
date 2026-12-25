// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// CLI verbs for Wave W2 provider/auth (login/logout/auth/model/
// fallback) over the hermes-* services, in the companion-CLI TTY
// ceremony style of src/features/account.ts and the W1 substrate CLI
// (src/cli/hermes-substrate.ts): pure-ish handlers (ctx, args) ->
// { code, text }; the lead wires runHermesAuthCli into main.ts.
//
// Secret discipline: no verb accepts or prints a secret VALUE. A
// literal secret-looking argv token refuses without echoing it.
// Secrets enter only through the injected TTY prompter dep (lead
// wires stdin/TTY prompting in main.ts) and land behind the injected
// token store, whose returned REF is the only thing config ever
// holds. With no prompter configured (non-TTY), api-key login refuses
// with guidance instead of reading a value from argv or stdin pipes.
// model/fallback write ONLY ref-shaped config into the hermes block
// through the W1 fold helpers; a literal credential there refuses.

import { mergeConfigRecords } from "../kernel/config.ts"
import {
  GEMINI_FLOW_REFUSAL,
  advanceHermesAuthFlow,
  getHermesAuthFlow,
  hermesAuthFlowForProfile,
  startHermesAuthFlow,
  type HermesAuthTokenResponse,
  type HermesAuthTransport,
} from "../features/hermes-auth-flows.ts"
import { maskHermesConfigForDisplay, parseHermesConfig } from "../features/hermes-config-schema.ts"
import { isLiteralTokenLike } from "../features/messenger-token.ts"
import { getHermesProviderProfile } from "../features/hermes-provider-profiles.ts"
import { parseHermesSecretRef } from "../features/hermes-secret-store.ts"

export interface HermesAuthCliCtx {
  dataDir: string
  config?: unknown
  env?: NodeJS.ProcessEnv
  /** TTY secret prompter wired by the lead. Absent means non-TTY: secret entry refuses with guidance. */
  prompter?: { promptSecret: (prompt: string) => Promise<string>; isTTY?: boolean }
  /** Injected auth-flow transport (device/pkce network steps). Absent means those logins refuse honestly. */
  transport?: HermesAuthTransport
  /** Token store: persists a prompted/exchanged secret and returns its ref. Values never return from here. */
  tokenStore?: { save: (input: { profileId: string; secret: string }) => Promise<string> | string; delete?: (profileId: string) => Promise<boolean> | boolean }
  /** Browser opener for --browser logins (argv-only, wired by lead). Absent means the URL is only printed. */
  browser?: { open: (url: string) => Promise<void> }
  /** Pool seam for logout/list (hermes-credential-pool shape). */
  pool?: {
    listEntries?: (profileId?: string) => ReadonlyArray<{ id: string; profileId: string; accountRef: string; status?: string }>
    removeByProfile?: (profileId: string) => number
  }
  /** Persists a folded hermes block (lead wires the durable writer). Absent means handlers report the would-write block as a dry run. */
  applyConfig?: (hermesBlock: Record<string, unknown>) => Promise<void> | void
  nowMs?: () => number
}

export interface HermesAuthCliResult {
  code: number
  text: string
  lines: string[]
  /** Folded hermes block when a model/fallback verb computed one (ref-shaped only). */
  config?: Record<string, unknown>
}

const USAGE = [
  "usage: omo-port hermes <login|logout|auth|model|fallback> ...",
  "  login <profile> [--browser]   (device/pkce flows print URLs/codes; secrets enter via TTY prompt or env ref only)",
  "  logout <profile>",
  "  auth status [profile] | auth list",
  "  model [set <profile> [model-id] [ref]]",
  "  fallback [set <profile/model> ...]",
].join("\n")

export const HERMES_AUTH_USAGE = USAGE

function result(code: number, text: string, extra?: { config?: Record<string, unknown> }): HermesAuthCliResult {
  return { code, text, lines: text === "" ? [] : text.split("\n"), ...(extra?.config !== undefined ? { config: extra.config } : {}) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Argv secret guard: any literal secret-looking token refuses before dispatch, never echoed. Secret REFS (env:/file:/keystore:) are references, not values, and pass. */
function hasLiteralSecretArg(args: readonly string[]): boolean {
  return args.some(
    (arg) =>
      arg !== "" &&
      !arg.startsWith("--") &&
      !arg.startsWith("env:") &&
      !arg.startsWith("file:") &&
      !arg.startsWith("keystore:") &&
      isLiteralTokenLike(arg),
  )
}

const SECRET_ARG_REFUSAL = "refused: secret values never travel via CLI arguments; use a TTY prompt or an env:/file:/keystore: ref"

// ---------------------------------------------------------------------------
// Ref-only config fold helpers (W1 fold surface)
// ---------------------------------------------------------------------------

export type HermesRefOnlyWriteResult =
  | { ok: true; block: Record<string, unknown> }
  | { ok: false; code: "literal_secret_refused" | "unknown_profile" | "invalid_ref" | "usage"; error: string; hint: string }

function currentHermesBlock(config: unknown): Record<string, unknown> {
  return parseHermesConfig(config ?? {}).config
}

/**
 * model set: writes ONLY {provider, model, credentialRef?} into the
 * hermes.model block. A credential position must be a valid secret
 * ref; a literal value refuses. Returns a fresh folded block through
 * the kernel merge (W1 fold helpers).
 */
export function withHermesModelConfig(
  config: unknown,
  input: { profileId: string; modelId?: string; credentialRef?: string },
): HermesRefOnlyWriteResult {
  const profile = getHermesProviderProfile(input.profileId)
  if (profile === undefined) {
    return { ok: false, code: "unknown_profile", error: "model set refused: unknown provider profile", hint: "Pass a profile id from the hermes provider registry." }
  }
  if (input.credentialRef !== undefined && input.credentialRef !== "") {
    const parsed = parseHermesSecretRef(input.credentialRef)
    if (!parsed.ok) {
      return { ok: false, code: parsed.code === "literal_secret_refused" ? "literal_secret_refused" : "invalid_ref", error: "model set refused: credential must be a secret ref (env:NAME, file:<path>, keystore:<service>/<name>)", hint: "Reference the credential; never paste its value into config." }
    }
  }
  const model: Record<string, unknown> = { provider: profile.id }
  if (input.modelId !== undefined && input.modelId !== "") model["default"] = input.modelId
  if (input.credentialRef !== undefined && input.credentialRef !== "") model["credentialRef"] = input.credentialRef
  const block = mergeConfigRecords(currentHermesBlock(config), { model })
  return { ok: true, block }
}

/** fallback set: appends validated {provider, model} entries to hermes.fallback_providers. Refs only; no credential position exists. */
export function withHermesFallbackConfig(
  config: unknown,
  entries: readonly string[],
): HermesRefOnlyWriteResult {
  const parsed: Array<{ provider: string; model?: string }> = []
  for (const entry of entries) {
    const slash = entry.indexOf("/")
    const providerId = slash > 0 ? entry.slice(0, slash) : entry
    const modelId = slash > 0 ? entry.slice(slash + 1) : undefined
    const profile = getHermesProviderProfile(providerId)
    if (profile === undefined) {
      return { ok: false, code: "unknown_profile", error: "fallback set refused: unknown provider profile", hint: "Pass entries as <profile> or <profile>/<model> from the registry." }
    }
    const item: { provider: string; model?: string } = { provider: profile.id }
    if (modelId !== undefined && modelId !== "") item.model = modelId
    parsed.push(item)
  }
  const existingRaw = currentHermesBlock(config)["fallback_providers"]
  const existing = Array.isArray(existingRaw) ? existingRaw.filter((item) => isRecord(item)) : []
  const merged = [...existing, ...parsed]
  const block = mergeConfigRecords(currentHermesBlock(config), { fallback_providers: merged })
  return { ok: true, block }
}

// ---------------------------------------------------------------------------
// Verbs
// ---------------------------------------------------------------------------

async function storePromptedSecret(ctx: HermesAuthCliCtx, profileId: string, promptLabel: string): Promise<{ ok: true; ref: string } | { ok: false; text: string }> {
  if (ctx.prompter === undefined || ctx.prompter.isTTY === false) {
    return {
      ok: false,
      text: `${profileId} login refused: no TTY prompter configured; secret entry requires an interactive terminal (or set the key env var and rerun with its env: ref)`,
    }
  }
  if (ctx.tokenStore === undefined) {
    return { ok: false, text: `${profileId} login refused: no credential store configured; the prompted value has nowhere safe to land` }
  }
  const secret = await ctx.prompter.promptSecret(promptLabel)
  if (typeof secret !== "string" || secret.trim() === "") {
    return { ok: false, text: `${profileId} login refused: empty secret at prompt; nothing stored` }
  }
  const ref = await ctx.tokenStore.save({ profileId, secret })
  const parsed = parseHermesSecretRef(ref)
  if (!parsed.ok) {
    return { ok: false, text: `${profileId} login refused: credential store returned a non-ref handle; nothing was written to config` }
  }
  return { ok: true, ref }
}

async function loginApiKeyProfile(ctx: HermesAuthCliCtx, profileId: string): Promise<HermesAuthCliResult> {
  const profile = getHermesProviderProfile(profileId)
  if (profile === undefined) return result(1, `login refused: unknown provider profile: ${profileId}\n${USAGE}`)
  // Env-ref path first: a configured env var is referenced, never read into config or printed.
  const env = ctx.env ?? process.env
  const configuredName = profile.envKeyNames.find((name) => {
    const value = env[name]
    return value !== undefined && value.trim() !== ""
  })
  if (configuredName !== undefined) {
    const ref = `env:${configuredName}`
    const folded = withHermesModelConfig(ctx.config ?? {}, { profileId, credentialRef: ref })
    if (!folded.ok) return result(1, `login refused: ${folded.error}`)
    if (ctx.applyConfig !== undefined) await ctx.applyConfig(folded.block)
    return result(0, `${profileId} login: configured via ref ${ref} (value never printed)`, { config: folded.block })
  }
  const stored = await storePromptedSecret(ctx, profileId, `${profileId} api key (hidden, stored behind a ref): `)
  if (!stored.ok) return result(1, stored.text)
  const folded = withHermesModelConfig(ctx.config ?? {}, { profileId, credentialRef: stored.ref })
  if (!folded.ok) return result(1, `login refused: ${folded.error}`)
  if (ctx.applyConfig !== undefined) await ctx.applyConfig(folded.block)
  return result(0, `${profileId} login: credential stored behind ref ${stored.ref} (value never printed)`, { config: folded.block })
}

async function loginFlowProfile(ctx: HermesAuthCliCtx, target: string, flowId: string, wantBrowser = false): Promise<HermesAuthCliResult> {
  const lookup = getHermesAuthFlow(flowId)
  if (!lookup.ok) {
    // qwen/gemini class refusals carry their honest reason; never a transport call.
    return result(1, `login refused: ${lookup.error}`)
  }
  const def = lookup.flow
  if (ctx.transport === undefined) {
    return result(1, `login refused: ${def.flowId} needs a network transport (wired by the companion CLI host); this handler runs no network itself`)
  }
  if (ctx.tokenStore === undefined) {
    return result(1, `login refused: ${def.flowId} needs a token store dep; tokens are never held in CLI state`)
  }
  const tokenStore = {
    save: async (input: { tokens: HermesAuthTokenResponse }) => {
      // Flow tokens cross only into the store dep; the CLI surfaces the returned ref.
      const secretish = input.tokens.apiKey ?? input.tokens.accessToken ?? ""
      return ctx.tokenStore!.save({ profileId: def.profileId, secret: secretish })
    },
  }
  const started = await startHermesAuthFlow(def.flowId, { transport: ctx.transport, profileId: def.profileId })
  if (!started.ok) return result(1, `login refused: ${started.error}`)
  const lines: string[] = [`${def.flowId} login for ${def.profileId}`]
  if (started.session.verificationUrl !== undefined) {
    lines.push(`verify: ${started.session.verificationUrl}`)
    if (wantBrowser && ctx.browser !== undefined) {
      try {
        await ctx.browser.open(started.session.verificationUrl)
        lines.push("browser: opened verification URL")
      } catch {
        lines.push("browser: opener refused; open the verify URL manually")
      }
    }
  }
  if (started.session.userCode !== undefined) lines.push(`code: ${started.session.userCode}`)
  lines.push(`next: ${started.instruction}`)
  if (def.kind === "device" || def.kind === "usercode" || def.kind === "upgrade" || def.kind === "anon-mint") {
    const advanced = await advanceHermesAuthFlow(started.session, { transport: ctx.transport, tokenStore, nowMs: ctx.nowMs })
    if (!advanced.ok) {
      if (advanced.code === "transport_failed" && advanced.error.includes("login failed")) {
        lines.push("status: waiting for approval (poll again from the CLI loop; no timers run here)")
        return result(0, lines.join("\n"))
      }
      return result(1, `login refused: ${advanced.error}\n${lines.join("\n")}`)
    }
    if (advanced.tokenRef !== undefined) {
      lines.push(`stored: ${advanced.tokenRef} (value never printed)`)
    } else {
      lines.push(`status: ${advanced.instruction}`)
    }
    return result(0, lines.join("\n"))
  }
  lines.push("status: complete the browser step, then exchange the code exactly once (loopback callback or paste)")
  return result(0, lines.join("\n"))
}

async function loginVerb(ctx: HermesAuthCliCtx, args: readonly string[]): Promise<HermesAuthCliResult> {
  const target = args.find((arg) => !arg.startsWith("--"))
  if (target === undefined || target === "") return result(1, `login refused: profile required\n${USAGE}`)
  const browser = args.includes("--browser")
  if (target.toLowerCase() === "gemini") {
    return result(1, `login refused: ${GEMINI_FLOW_REFUSAL}`)
  }
  const flowId = hermesAuthFlowForProfile(target, { codexBrowser: browser })
  const profile = getHermesProviderProfile(target)
  // Flow-mapped profiles (including the xai-oauth registry-row login)
  // always take their flow; unsupported flows (qwen) refuse honestly inside.
  if (flowId !== undefined) return loginFlowProfile(ctx, target, flowId, browser)
  if (profile === undefined) return result(1, `login refused: unknown provider profile: ${target}\n${USAGE}`)
  return loginApiKeyProfile(ctx, profile.id)
}

async function logoutVerb(ctx: HermesAuthCliCtx, args: readonly string[]): Promise<HermesAuthCliResult> {
  const target = args[0]
  if (target === undefined || target === "") return result(1, `logout refused: profile required\n${USAGE}`)
  const profile = getHermesProviderProfile(target)
  const profileId = profile?.id ?? target
  let removed = 0
  if (ctx.pool?.removeByProfile !== undefined) removed = ctx.pool.removeByProfile(profileId)
  if (removed > 0) return result(0, `${profileId} logout: removed ${removed} pooled credential(s)`)
  if (ctx.tokenStore?.delete !== undefined) {
    const deleted = await ctx.tokenStore.delete(profileId)
    if (deleted) return result(0, `${profileId} logout: credential removed from store`)
  }
  if (ctx.pool === undefined && ctx.tokenStore?.delete === undefined) {
    return result(1, `${profileId} logout refused: no credential store configured; nothing was removed`)
  }
  return result(0, `${profileId} logout: not logged in (no stored credential found)`)
}

async function authVerb(ctx: HermesAuthCliCtx, args: readonly string[]): Promise<HermesAuthCliResult> {
  const sub = args[0] ?? "status"
  if (sub === "list") {
    const entries = ctx.pool?.listEntries !== undefined ? ctx.pool.listEntries() : []
    if (entries.length === 0) return result(0, "no pooled hermes credentials (refs only ever listed)")
    const lines = entries.map((entry) => `${entry.profileId} ${entry.accountRef}${entry.status !== undefined && entry.status !== "active" ? ` [${entry.status}]` : ""}`)
    return result(0, lines.join("\n"))
  }
  if (sub === "status") {
    const target = args[1]
    const env = ctx.env ?? process.env
    if (target !== undefined && target !== "") {
      const profile = getHermesProviderProfile(target)
      if (profile === undefined) return result(1, `auth status refused: unknown provider profile: ${target}`)
      const pooled = ctx.pool?.listEntries !== undefined ? ctx.pool.listEntries(profile.id).length : 0
      const envConfigured = profile.envKeyNames.filter((name) => {
        const value = env[name]
        return value !== undefined && value.trim() !== ""
      })
      const lines = [
        `profile: ${profile.id}`,
        `wire: ${profile.wire}`,
        `auth: ${profile.authMode}`,
        `pooled: ${pooled}`,
        `env refs configured: ${envConfigured.map((name) => `env:${name}`).join(", ") || "none"}`,
      ]
      return result(0, lines.join("\n"))
    }
    const block = currentHermesBlock(ctx.config ?? {})
    const masked = maskHermesConfigForDisplay(block)
    return result(0, `hermes auth status\n${JSON.stringify(masked, null, 2)}`)
  }
  return result(1, `auth: unknown subcommand: ${sub}\n${USAGE}`)
}

async function modelVerb(ctx: HermesAuthCliCtx, args: readonly string[]): Promise<HermesAuthCliResult> {
  const sub = args[0]
  if (sub === undefined || sub === "show" || sub === "view") {
    const block = currentHermesBlock(ctx.config ?? {})
    const model = block["model"]
    const masked = maskHermesConfigForDisplay({ model: model ?? null })
    return result(0, JSON.stringify(masked, null, 2))
  }
  if (sub === "set") {
    const profileId = args[1]
    if (profileId === undefined || profileId === "") return result(1, `model set refused: profile required\n${USAGE}`)
    const refArg = args.find((arg) => parseHermesSecretRef(arg).ok && arg.includes(":"))
    const modelArg = args[2] !== undefined && args[2] !== refArg ? args[2] : undefined
    const folded = withHermesModelConfig(ctx.config ?? {}, {
      profileId,
      ...(modelArg !== undefined ? { modelId: modelArg } : {}),
      ...(refArg !== undefined ? { credentialRef: refArg } : {}),
    })
    if (!folded.ok) return result(1, `model set refused: ${folded.error}`)
    let note = "dry-run: no config writer configured; block returned for the lead to persist"
    if (ctx.applyConfig !== undefined) {
      await ctx.applyConfig(folded.block)
      note = "persisted via config writer (ref-shaped only)"
    }
    return result(0, `model set: ${profileId}${modelArg !== undefined ? `/${modelArg}` : ""}\n${note}`, { config: folded.block })
  }
  return result(1, `model: unknown subcommand: ${sub}\n${USAGE}`)
}

async function fallbackVerb(ctx: HermesAuthCliCtx, args: readonly string[]): Promise<HermesAuthCliResult> {
  const sub = args[0]
  if (sub === undefined || sub === "show" || sub === "view") {
    const block = currentHermesBlock(ctx.config ?? {})
    const chain = block["fallback_providers"] ?? block["fallback"] ?? []
    return result(0, JSON.stringify(maskHermesConfigForDisplay({ fallback_providers: chain }), null, 2))
  }
  if (sub === "set") {
    const entries = args.slice(1).filter((arg) => arg !== "")
    if (entries.length === 0) return result(1, `fallback set refused: at least one <profile/model> entry required\n${USAGE}`)
    const folded = withHermesFallbackConfig(ctx.config ?? {}, entries)
    if (!folded.ok) return result(1, `fallback set refused: ${folded.error}`)
    let note = "dry-run: no config writer configured; block returned for the lead to persist"
    if (ctx.applyConfig !== undefined) {
      await ctx.applyConfig(folded.block)
      note = "persisted via config writer (ref-shaped only)"
    }
    return result(0, `fallback set: ${entries.join(", ")}\n${note}`, { config: folded.block })
  }
  return result(1, `fallback: unknown subcommand: ${sub}\n${USAGE}`)
}

export const HERMES_AUTH_VERBS = {
  login: loginVerb,
  logout: logoutVerb,
  auth: authVerb,
  model: modelVerb,
  fallback: fallbackVerb,
} as const

/**
 * Dispatches one auth verb. The first arg is the verb
 * (login|logout|auth|model|fallback); anything else is a usage
 * refusal. Lead wiring: call from main.ts runCli with `hermes auth`
 * stripped (or `hermes` stripped and this module owning the verb), a
 * ctx carrying dataDir/config/env plus the TTY prompter and transport
 * the host provides, and print result.text verbatim.
 */
export async function runHermesAuthCli(ctx: HermesAuthCliCtx, args: readonly string[]): Promise<HermesAuthCliResult> {
  const verb = args[0]
  if (verb === undefined || verb === "--help" || verb === "-h" || verb === "help") {
    return result(verb === undefined ? 1 : 0, USAGE)
  }
  if (hasLiteralSecretArg(args.slice(1))) {
    return result(1, SECRET_ARG_REFUSAL)
  }
  const handler = HERMES_AUTH_VERBS[verb as keyof typeof HERMES_AUTH_VERBS]
  if (handler === undefined) return result(1, `unknown hermes auth verb: ${verb}\n${USAGE}`)
  return handler(ctx, args.slice(1))
}
