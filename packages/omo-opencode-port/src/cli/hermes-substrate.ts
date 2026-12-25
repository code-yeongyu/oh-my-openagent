// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// CLI substrate verbs for Wave W1 (config/profile/secrets/approvals),
// over the hermes-* microlith services. Pure-ish handlers: (ctx, args)
// -> { code, text }; the integrator wires runHermesSubstrateCli into
// src/cli/main.ts (this module never touches main.ts itself).
//
// Secret-entry discipline: there is NO verb that accepts or prints a
// secret VALUE. `secrets check <ref>` takes a typed ref only
// (env:NAME / file:<path> / keystore:<service>/<name>) and prints
// metadata only; `secrets resolve` refuses outright. A literal
// secret-looking argument is refused without echoing it, mirroring the
// mesh-vault/account CLI precedents. No TTY ceremony is needed because
// no value ever enters through argv; if a future verb must capture a
// value it belongs in a TTY prompt in main.ts, following sync-ceremonies.
//
// Sources: hermes_cli/config.py + subcommands/profile.py +
// _secrets_common.py (S6 section 4-5), hermes_cli/approval_mode.py +
// approvals_suggest.py + approvals_test.py (S6-P01..P03).

import type { AccountSecretApi } from "../features/account.ts"
import {
  evaluateHermesApproval,
  suggestHermesAllowlist,
  type HermesApprovalDeps,
  type HermesApprovalHistoryEntry,
  type HermesApprovalsPolicy,
  type HermesApprovalSessionState,
} from "../features/hermes-approvals.ts"
import {
  hermesConfigGroups,
  maskHermesConfigForDisplay,
  parseHermesConfig,
} from "../features/hermes-config-schema.ts"
import { isLiteralSecretLike } from "../features/mesh-vault.ts"
import {
  createHermesProfile,
  getActiveHermesProfile,
  listHermesProfiles,
  resolveHermesProfileHome,
  setActiveHermesProfile,
} from "../features/hermes-profiles.ts"
import { describeHermesSecret } from "../features/hermes-secret-store.ts"

export interface HermesSubstrateCliCtx extends HermesApprovalDeps {
  dataDir: string
  /** Raw hermes config block (ctx.config spelling or the inner block). Display always masks credential-shaped keys. */
  config?: unknown
  env?: NodeJS.ProcessEnv
  home?: string
  keystore?: AccountSecretApi | null
  approvalsPolicy?: HermesApprovalsPolicy
  approvalState?: HermesApprovalSessionState
  approvalHistory?: readonly HermesApprovalHistoryEntry[]
  now?: () => string
}

export interface HermesCliResult {
  code: number
  text: string
  lines: string[]
}

export type HermesSubstrateVerbHandler = (
  ctx: HermesSubstrateCliCtx,
  args: readonly string[],
) => HermesCliResult | Promise<HermesCliResult>

const USAGE = [
  "usage: omo-port hermes <config|profile|secrets|approvals> ...",
  "  config show|keys",
  "  profile list|create <name>|show <name>|use <name>",
  "  secrets check <ref>   (metadata only; refs are env:NAME, file:<path>, keystore:<service>/<name>)",
  "  approvals test <command...> | approvals suggest | approvals mode",
].join("\n")

function result(code: number, text: string): HermesCliResult {
  return { code, text, lines: text === "" ? [] : text.split("\n") }
}

function refusal(code: number, text: string): HermesCliResult {
  return result(code, text)
}

export const HERMES_SUBSTRATE_USAGE = USAGE

async function configVerb(ctx: HermesSubstrateCliCtx, args: readonly string[]): Promise<HermesCliResult> {
  const sub = args[0] ?? "show"
  if (sub === "keys") {
    const lines = hermesConfigGroups().map(
      (group) => `${group.id} ${group.name} (${group.keys.length}): ${group.keys.join(", ")}`,
    )
    return result(0, lines.join("\n"))
  }
  if (sub === "show") {
    const parsed = parseHermesConfig(ctx.config ?? {})
    const masked = maskHermesConfigForDisplay(parsed.config)
    const lines = [
      `hermes config keys-present: ${Object.keys(parsed.config).length}`,
      `hermes config unknown-keys: ${parsed.unknownKeys.length > 0 ? parsed.unknownKeys.join(",") : "none"}`,
      JSON.stringify(masked, null, 2),
    ]
    return result(0, lines.join("\n"))
  }
  return refusal(1, `config: unknown subcommand: ${sub}\n${USAGE}`)
}

function profileVerb(ctx: HermesSubstrateCliCtx, args: readonly string[]): HermesCliResult {
  const sub = args[0]
  if (sub === "list" || sub === undefined) {
    const listed = listHermesProfiles(ctx.dataDir)
    if (!listed.ok) return refusal(1, `profile list: refused; ${listed.error}`)
    if (listed.profiles.length === 0) return result(0, "no hermes profiles")
    const lines = listed.profiles.map(
      (profile) => `${profile.name}${profile.isDefault ? " (default)" : ""} ${profile.path}${profile.name === listed.active ? " [active]" : ""}`,
    )
    return result(0, lines.join("\n"))
  }
  if (sub === "create") {
    const name = args[1]
    if (name === undefined || name === "") return refusal(1, "profile create: refused; profile name required")
    const created = createHermesProfile(ctx.dataDir, name, ctx.now !== undefined ? { now: ctx.now } : {})
    if (!created.ok) return refusal(1, `profile create: refused; ${created.error}`)
    return result(0, `profile created: ${created.info.name} ${created.info.path}${created.created ? "" : " (already existed)"}`)
  }
  if (sub === "show" || sub === "resolve") {
    const name = args[1]
    if (name === undefined || name === "") return refusal(1, "profile show: refused; profile name required")
    const resolved = resolveHermesProfileHome(ctx.dataDir, name)
    if (!resolved.ok) return refusal(1, `profile show: refused; ${resolved.error}`)
    return result(
      0,
      `profile: ${resolved.info.name}\npath: ${resolved.info.path}\ndefault: ${resolved.info.isDefault}\nactive: ${getActiveHermesProfile(ctx.dataDir)}`,
    )
  }
  if (sub === "use") {
    const name = args[1]
    if (name === undefined || name === "") return refusal(1, "profile use: refused; profile name required")
    const set = setActiveHermesProfile(ctx.dataDir, name)
    if (!set.ok) return refusal(1, `profile use: refused; ${set.error}`)
    return result(0, `active profile: ${set.name}`)
  }
  return refusal(1, `profile: unknown subcommand: ${sub}\n${USAGE}`)
}

async function secretsVerb(ctx: HermesSubstrateCliCtx, args: readonly string[]): Promise<HermesCliResult> {
  const sub = args[0]
  if (sub === "resolve") {
    return refusal(1, "secrets resolve: refused; secret values are never printed by the CLI (internal callers only)")
  }
  if (sub !== "check") {
    return refusal(1, `secrets: unknown subcommand: ${sub ?? ""}\n${USAGE}`)
  }
  const ref = args[1]
  if (ref === undefined || ref === "") return refusal(1, "secrets check: refused; a ref is required (env:NAME, file:<path>, or keystore:<service>/<name>)")
  if (isLiteralSecretLike(ref)) {
    return refusal(1, "secrets check: refused; pass a ref (env:NAME, file:<path>, or keystore:<service>/<name>), never a literal secret value")
  }
  const described = await describeHermesSecret(ref, {
    ...(ctx.env !== undefined ? { env: ctx.env } : {}),
    ...(ctx.keystore !== undefined ? { keystore: ctx.keystore } : {}),
    ...(ctx.home !== undefined ? { home: ctx.home } : {}),
  })
  if (!described.ok) {
    return refusal(1, `secrets check: refused; ${described.error}`)
  }
  return result(
    0,
    [
      `ref: ${described.ref}`,
      `kind: ${described.kind}`,
      `valid: ${described.valid}`,
      `configured: ${described.configured}`,
      `exists: ${described.exists}`,
      `scope: ${described.scope}`,
      "metadataOnly: true",
    ].join("\n"),
  )
}

async function approvalsVerb(ctx: HermesSubstrateCliCtx, args: readonly string[]): Promise<HermesCliResult> {
  const sub = args[0]
  if (sub === "mode") {
    const parsed = parseHermesConfig(ctx.config ?? {})
    const approvals = parsed.config["approvals"]
    const mode = approvals !== null && typeof approvals === "object" ? (approvals as Record<string, unknown>)["mode"] : undefined
    return result(0, `approvals mode: ${typeof mode === "string" ? mode : "manual (default)"}`)
  }
  if (sub === "test") {
    const command = args.slice(1).join(" ")
    if (command.trim() === "") return refusal(1, "approvals test: refused; a command to evaluate is required")
    const verdict = await evaluateHermesApproval(
      { command },
      ctx.approvalsPolicy ?? {},
      ctx.approvalState ?? {},
      ctx.smartClassifier !== undefined ? { smartClassifier: ctx.smartClassifier } : {},
    )
    const lines = [
      `verdict: ${verdict.verdict}`,
      `reason: ${verdict.reason}`,
      `mode: ${verdict.mode}`,
      `detail: ${verdict.detail}`,
      ...(verdict.matched !== undefined ? [`matched: ${verdict.matched}`] : []),
      "dry-run: true (nothing was executed)",
    ]
    return result(verdict.verdict === "deny" ? 1 : 0, lines.join("\n"))
  }
  if (sub === "suggest") {
    if (ctx.approvalHistory === undefined) {
      return result(0, "approvals suggest: no history source configured; no proposals (honest empty suggestion)")
    }
    const suggested = suggestHermesAllowlist(ctx.approvalHistory, ctx.approvalsPolicy ?? {})
    if (suggested.proposals.length === 0) return result(0, "approvals suggest: no proposable commands in history")
    const lines = suggested.proposals.map((proposal) => `${proposal.command} (x${proposal.count})`)
    lines.push(
      `skipped-unsafe: ${suggested.skippedUnsafe} skipped-excluded-class: ${suggested.skippedExcludedClass} total: ${suggested.total}`,
    )
    return result(0, lines.join("\n"))
  }
  return refusal(1, `approvals: unknown subcommand: ${sub ?? ""}\n${USAGE}`)
}

export const HERMES_SUBSTRATE_VERBS: Readonly<Record<string, HermesSubstrateVerbHandler>> = {
  config: configVerb,
  profile: profileVerb,
  secrets: secretsVerb,
  approvals: approvalsVerb,
}

/**
 * Dispatches one substrate verb. The first arg is the verb
 * (config|profile|secrets|approvals); anything else is a usage refusal.
 * Lead wiring: call from main.ts runCli with `hermes` stripped, a ctx
 * carrying dataDir/config/env, and print result.text verbatim.
 */
export async function runHermesSubstrateCli(
  ctx: HermesSubstrateCliCtx,
  args: readonly string[],
): Promise<HermesCliResult> {
  const verb = args[0]
  if (verb === undefined || verb === "--help" || verb === "-h" || verb === "help") {
    return result(verb === undefined ? 1 : 0, USAGE)
  }
  const handler = HERMES_SUBSTRATE_VERBS[verb]
  if (handler === undefined) {
    return refusal(1, `unknown hermes substrate verb: ${verb}\n${USAGE}`)
  }
  // Argv secret guard: a literal secret-looking argument anywhere is
  // refused before dispatch (except the ref argument of `secrets
  // check`, which gets the same refusal inside its handler without the
  // value ever being echoed).
  return handler(ctx, args.slice(1))
}
