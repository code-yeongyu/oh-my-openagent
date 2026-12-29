// @ts-check
// The anthropic-subscription lane as the pinned engine resolves it (the `anthropic-subscription` builtin's accounts.js,
// auth-lane.js and settings.js; #6784): the stored claude-cli accounts and their block state in auth.json, the
// CLAUDE_CODE_OAUTH_TOKEN[_N] environment slots, and the `enabled` / `tokenInjection` settings. Read-only. It reads
// credential slots, so a finding carries counts and states only: never a token, an account name or a profile field.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { canonicalAgentDir } from "./agent-dir.js"
import { readAuthStore } from "./auth-store.js"
import { finding } from "./diagnostics-findings.js"

/** @typedef {import("./diagnostics-contract").DiagnosticFinding} DiagnosticFinding */
/** @typedef {Readonly<Record<string, string | undefined>>} Env */
/** @typedef {Record<string, unknown>} Slot */

const PROVIDER_IDS = ["anthropic-subscription", "claude-sdk-oauth"]
const SETTINGS_KEYS = ["anthropicSubscriptionProvider", "claudeSdkOauthProvider"]
const TOKEN_INJECTIONS = new Set(["oauth-slots", "config-dir", "ambient"])
const ENV_SLOTS = [
  ["env", "CLAUDE_CODE_OAUTH_TOKEN"],
  ...Array.from({ length: 15 }, (_, index) => [`env-${index + 2}`, `CLAUDE_CODE_OAUTH_TOKEN_${index + 2}`]),
]
const LOGIN = "run omo, then /login anthropic-subscription"
/** The engine's claude-cli account dir id (claude-cli-account-dir.ts `isValidAccountDirId`). */
const ACCOUNT_DIR_ID = /^[0-9a-f]{32}$/

/** @param {unknown} value @returns {value is Slot} */
const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value)

/** @param {DiagnosticFinding["level"]} level @param {string} message @param {Record<string, unknown>} details */
const report = (level, message, details) =>
  finding("anthropic-subscription", level, `anthropic-subscription: ${message}`, details)

/** @param {string | undefined} value */
function envBoolean(value) {
  const lowered = value?.toLowerCase()
  if (lowered === "1" || lowered === "true") return true
  if (lowered === "0" || lowered === "false") return false
  return undefined
}

/**
 * The provider settings the lane reads: the global settings block (new key first, the pre-rename key as the engine's
 * fallback), then the SENPI_CLAUDE_SDK_OAUTH_* overrides. A settings file that does not parse is `settings.packages`'s
 * finding; here it only contributes nothing.
 * @param {string} agentDir @param {Env} env
 */
function laneSettings(agentDir, env) {
  /** @type {unknown} */
  let settingsFile
  try {
    settingsFile = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))
  } catch {
    settingsFile = undefined
  }
  const block = isRecord(settingsFile) ? SETTINGS_KEYS.map((key) => settingsFile[key]).find(isRecord) : undefined
  const enabled =
    envBoolean(env.SENPI_CLAUDE_SDK_OAUTH_ENABLED) ?? (typeof block?.enabled === "boolean" ? block.enabled : undefined)
  const injection = env.SENPI_CLAUDE_SDK_OAUTH_TOKEN_INJECTION ?? block?.tokenInjection
  return { enabled, tokenInjection: TOKEN_INJECTIONS.has(String(injection)) ? String(injection) : undefined }
}

/** An auth_error on a claude-cli slot that no Claude CLI verdict backs is not the engine's to honour (senpi#5623). @param {Slot} slot */
function isForeignAuthBlock(slot) {
  if (slot.store !== "claude-cli" || slot.blockReason !== "auth_error" || slot.signInRequired === "login_expired")
    return false
  const verdict = isRecord(slot.authVerdict) ? slot.authVerdict : undefined
  return verdict?.dirId !== slot.dirId || verdict?.at !== slot.blockedAt
}

/**
 * The engine's reading of one slot. `isServableAccountSlot` refuses a claude-cli slot that must sign in again or whose
 * `dirId` names no account dir, and `clearExpiredBlocks` drops every block with no deadline or a passed one (never
 * `signInRequired`) before selection, so such a block leaves the slot selectable.
 * @param {Slot} slot @param {number} now @returns {"sign_in" | "blocked" | "ready"}
 */
function slotState(slot, now) {
  if (slot.signInRequired !== undefined) return "sign_in"
  if (slot.store === "claude-cli" && !(typeof slot.dirId === "string" && ACCOUNT_DIR_ID.test(slot.dirId)))
    return "sign_in"
  const live = typeof slot.blockedUntil === "number" && slot.blockedUntil > now
  if (!live || isForeignAuthBlock(slot)) return "ready"
  return slot.blockReason === "auth_error" ? "sign_in" : "blocked"
}

/**
 * @param {{ env?: Env, home?: string, now?: () => number }} [options]
 * @returns {DiagnosticFinding[]}
 */
export function anthropicSubscriptionFindings(options = {}) {
  const env = options.env ?? process.env
  const now = (options.now ?? Date.now)()
  const agentDir = canonicalAgentDir(env, options.home)
  const auth = readAuthStore(join(agentDir, "auth.json"))
  if (auth.malformed)
    return [
      report("warn", "auth.json could not be parsed, so the account lane cannot be checked", {
        state: "auth_unreadable",
      }),
    ]
  const credential = PROVIDER_IDS.map((id) => auth.entries[id]).find(isRecord)
  const stored = Array.isArray(credential?.accounts) ? credential.accounts.filter(isRecord) : []
  const cliSlots = stored.filter((slot) => slot.store === "claude-cli")
  const listed = cliSlots.filter((slot) => typeof slot.name === "string" && slot.name.trim() !== "")
  const unnamed = cliSlots.length - listed.length
  const retired = stored.length - cliSlots.length
  const slotStates = isRecord(credential?.slotState) ? credential.slotState : {}
  const envSlots = ENV_SLOTS.filter(([, variable]) => Boolean(env[variable])).map(([name]) => {
    const persisted = slotStates[name]
    return isRecord(persisted) ? persisted : {}
  })
  const settings = laneSettings(agentDir, env)
  if (
    credential === undefined &&
    envSlots.length === 0 &&
    settings.enabled === undefined &&
    settings.tokenInjection === undefined
  )
    return []

  const accounts = [...listed, ...envSlots]
  const lane = settings.tokenInjection ?? (accounts.length > 0 ? "oauth-slots" : "ambient")
  /** @type {DiagnosticFinding[]} */
  const findings = []
  if (retired > 0)
    findings.push(
      report(
        "warn",
        `${retired} account(s) saved by the retired sign-in are no longer used; ${LOGIN} to sign in again`,
        {
          state: "retired_sign_in",
          retired,
        },
      ),
    )
  if (lane === "ambient") {
    if (settings.tokenInjection !== "ambient" && unnamed > 0)
      findings.push(
        report(
          "fail",
          `${unnamed} stored account(s) have no name, so every turn is refused; ${LOGIN} to add a named account`,
          {
            state: "unnamed_account",
            lane,
            unnamed,
          },
        ),
      )
    else if (settings.enabled === true || settings.tokenInjection === "ambient")
      findings.push(
        report(
          "notice",
          `no managed account; turns use the host Claude CLI's own login and fail while that CLI is signed out (${LOGIN} to add one)`,
          { state: "ambient", lane },
        ),
      )
    else
      findings.push(
        report("fail", `no usable account, so the provider is unavailable; ${LOGIN} or set CLAUDE_CODE_OAUTH_TOKEN`, {
          state: "no_account",
          lane,
        }),
      )
    return findings
  }
  if (accounts.length === 0) {
    findings.push(
      report(
        "fail",
        `tokenInjection is ${lane} but no account is configured, so every turn fails; ${LOGIN} or set CLAUDE_CODE_OAUTH_TOKEN`,
        {
          state: "no_account",
          lane,
        },
      ),
    )
    return findings
  }

  const states = accounts.map((slot) => slotState(slot, now))
  const ready = states.filter((state) => state === "ready").length
  const signInRequired = states.filter((state) => state === "sign_in").length
  const blocked = states.length - ready - signInRequired
  const counts = { lane, accounts: accounts.length, ready, signInRequired, blocked }
  if (ready === 0 && blocked === 0)
    findings.push(
      report("fail", `all ${accounts.length} account(s) need a new sign-in or token; ${LOGIN}`, {
        state: "sign_in_required",
        ...counts,
      }),
    )
  else if (ready === 0) {
    // Only a blocked account recovers by waiting; a sign-in-required one's re-probe deadline is not a reset.
    const until = new Date(
      Math.min(
        ...accounts.map((slot, index) =>
          states[index] === "blocked" && typeof slot.blockedUntil === "number" ? slot.blockedUntil : Infinity,
        ),
      ),
    ).toISOString()
    findings.push(
      report("warn", `no account can serve until ${until} (${blocked} blocked, ${signInRequired} need a new sign-in)`, {
        state: "all_blocked",
        until,
        ...counts,
      }),
    )
  } else {
    const unusable = signInRequired + blocked
    findings.push(
      report(
        "ok",
        `${ready} of ${accounts.length} account(s) ready (${lane})${unusable === 0 ? "" : `; ${signInRequired} need a new sign-in, ${blocked} blocked`}`,
        { state: "ready", ...counts },
      ),
    )
  }
  return findings
}
