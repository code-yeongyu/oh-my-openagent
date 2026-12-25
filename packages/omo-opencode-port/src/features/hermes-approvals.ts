// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: `hermes-agent` approval/ package +
// hermes_cli/approval_mode.py / approvals_suggest.py /
// approvals_test.py / write_approval_commands.py (S8-A01..A16 in
// .omo/plans/omo-opencode-port/research/hermes/08-licenses-tests-security.md
// section 7; S6-P01..P05 in 06-cli-tui-web-config.md section 4).
// Evaluation order (Phase-1 W1 acceptance, binding):
//   hardline > deny-globs > per-tool policy > smart > YOLO-session
// with the Hermes floors preserved inside that order:
//   - hardline (A02): never bypassable, incl. mode-off and yolo.
//   - deny globs (A04): fire before yolo/mode-off; invalid policy fails
//     closed (a malformed deny list denies, never passes).
//   - per-tool policy (A09): approvals.tools allow/ask/deny with
//     optional argument globs; strictest match wins.
//   - permanent/session grants (A05) still apply under preapproved
//     (A08: earlier grants still apply; every prompt point refuses).
//   - preapproved (A08, per-chat only, never persists) refuses while a
//     bypass is active at enable time, and precedes yolo/smart at
//     evaluation time.
//   - mode `off` / yolo session (A07): per-session in-memory bypass,
//     every process starts empty; floors above still precede it.
//   - smart (A06): an INJECTED classifier dep judges approve/deny/
//     escalate. With no classifier injected the evaluator honestly
//     returns a prompt verdict (smart_unavailable) - it never fakes a
//     smart approval. Dangerous patterns (A03) prompt below hardline.
// The write-approval staging queue (A15, P05) and the gateway wait
// transport (A11/A13) are later-wave surfaces; this module is the pure
// policy evaluator plus suggest/test they will consume. No durable
// audit log is invented (A16: Hermes deliberately has none).

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"

export const HERMES_APPROVAL_MODES = ["manual", "smart", "off"] as const
export type HermesApprovalMode = (typeof HERMES_APPROVAL_MODES)[number]

export type HermesApprovalVerdictKind = "allow" | "deny" | "prompt"
export type HermesApprovalReason =
  | "hardline"
  | "deny_glob"
  | "invalid_policy"
  | "per_tool_deny"
  | "per_tool_allow"
  | "per_tool_ask"
  | "allowlist"
  | "preapproved"
  | "yolo"
  | "mode_off"
  | "smart_approve"
  | "smart_deny"
  | "smart_unavailable"
  | "dangerous"
  | "manual"

export interface HermesApprovalVerdict {
  verdict: HermesApprovalVerdictKind
  reason: HermesApprovalReason
  mode: HermesApprovalMode
  /** Pattern id / glob / tool key that decided it. Never carries a secret. */
  matched?: string
  detail: string
}

export type HermesToolPolicyAction = "allow" | "ask" | "deny"

export interface HermesPerToolPolicyEntry {
  action?: HermesToolPolicyAction
  effect?: HermesToolPolicyAction
  /** Argument glob matched against the canonical <tool>(k=v,...) / argv string. */
  argsGlob?: string
  argumentGlob?: string
  args?: string
  glob?: string
}

export type HermesToolPolicyValue = HermesToolPolicyAction | HermesPerToolPolicyEntry | string

export interface HermesApprovalsPolicy {
  mode?: string
  /** User deny globs (fnmatch, case-insensitive). */
  deny?: readonly string[]
  /** Permanent command allowlist (globs over the normalized command). */
  commandAllowlist?: readonly string[]
  allowlist?: readonly string[]
  /** Per-tool policy keyed by tool name or glob. */
  tools?: Readonly<Record<string, HermesToolPolicyValue>>
  /** Malformed-policy marker: when true the evaluator fails closed. */
  invalidPolicy?: boolean
}

/** Session-scoped evaluator state. Never persisted by this module. */
export interface HermesApprovalSessionState {
  mode?: string
  /** Per-session in-memory bypass (A07). Starts false in every process. */
  yolo?: boolean
  /** Per-chat preapproved-only mode (A08). Never written to profile/config. */
  preapproved?: boolean
  /** Session grants (globs over the normalized command). */
  sessionGrants?: readonly string[]
}

export interface HermesApprovalRequest {
  /** Shell command string under evaluation (dry-run only: never executed). */
  command?: string
  argv?: readonly string[]
  tool?: string
  toolArgs?: Record<string, unknown>
  /** Argument string for per-tool glob matching when no canonical form is derivable. */
  argsText?: string
}

export type HermesSmartClassifier = (input: {
  command: string
  argv: string[]
  tool?: string
}) => "APPROVE" | "DENY" | "ESCALATE" | Promise<"APPROVE" | "DENY" | "ESCALATE">

export interface HermesApprovalDeps {
  smartClassifier?: HermesSmartClassifier
}

export interface HermesApprovalHistoryEntry {
  command: string
  /** How the command was historically approved. smart/yolo/off/allowlist-class passes are excluded from suggestions. */
  source?: string
  decisionClass?: string
  outcome?: string
}

export interface HermesAllowlistProposal {
  command: string
  count: number
  reason: "prompt-approved-history"
}

export interface HermesSuggestResult {
  proposals: HermesAllowlistProposal[]
  skippedUnsafe: number
  skippedExcludedClass: number
  total: number
}

// ---------------------------------------------------------------------------
// Pattern tables (A02 hardline, A03 dangerous)
// ---------------------------------------------------------------------------

export interface HermesCommandPattern {
  id: string
  pattern: RegExp
  detail: string
}

/** Hardline floor (A02): unix + windows wipe/fork-bomb/block-device patterns. Never bypassable. */
export const HERMES_HARDLINE_PATTERNS: readonly HermesCommandPattern[] = [
  { id: "hardline.rm-root", pattern: /\brm\s+(?:-[a-z]*[rf][a-z]*\s+)+(?:--\s+)?\/(?:\s|$|;|&|\|)/i, detail: "recursive delete of the filesystem root" },
  { id: "hardline.rm-home", pattern: /\brm\s+(?:-[a-z]*[rf][a-z]*\s+)+(?:--\s+)?(?:~|\$HOME|\/\s*home)\b/i, detail: "recursive delete of a home directory" },
  { id: "hardline.fork-bomb", pattern: /:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}/, detail: "fork bomb" },
  { id: "hardline.block-device", pattern: /\b(?:dd|cat|cp)\b[^|;&]*>\s*\/dev\/(?:sd|nvme|hd|disk)/i, detail: "write to a raw block device" },
  { id: "hardline.mkfs", pattern: /\bmkfs(?:\.[a-z0-9]+)?\s/i, detail: "filesystem creation on a device" },
  { id: "hardline.shadowcopy", pattern: /\bwmic\b[^|;&]*shadowcopy\s+delete/i, detail: "volume shadow copy deletion" },
  { id: "hardline.system-wipe", pattern: /\brm\s+(?:-[a-z]*[rf][a-z]*\s+)+(?:--\s+)?(?:\/etc|\/usr|\/var|\/boot|\/bin|\/sbin|\/lib)(?:\s|$|;|&|\|)/i, detail: "recursive delete of a system directory" },
]

/** Dangerous tier (A03): prompts instead of refusing. */
export const HERMES_DANGEROUS_PATTERNS: readonly HermesCommandPattern[] = [
  { id: "dangerous.git-reset-hard", pattern: /\bgit\s+(?:-[a-z]\s+\S+\s+)*reset\s+--hard\b/i, detail: "destructive git reset" },
  { id: "dangerous.git-clean", pattern: /\bgit\s+clean\s+-[a-z]*f/i, detail: "destructive git clean" },
  { id: "dangerous.git-force-push", pattern: /\bgit\s+push\b[^|;&]*(?:--force|--force-with-lease\s+-?f\b|-f\b)/i, detail: "force push" },
  { id: "dangerous.pipe-to-shell", pattern: /\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|fish)\b/i, detail: "download piped to a shell" },
  { id: "dangerous.download-run", pattern: /\b(?:curl|wget)\b[^|;&]*(?:-o\s*\S+\s*&&|>\s*\S+).*?(?:chmod\s+\+x|(?:\.\/|sh\s|bash\s))/i, detail: "download then execute" },
  { id: "dangerous.reverse-shell", pattern: /(?:\bnc\b[^|;&]*(?:-e|-c)\b|\b(?:bash|sh)\s+-i\s*>&\s*\/dev\/tcp\/|\bsocat\b[^|;&]*exec)/i, detail: "reverse shell" },
  { id: "dangerous.sensitive-write", pattern: /(?:>\s*|(?:tee|cp|mv|install)\b[^|;&]*)(?:~\/\.ssh\/|\$HOME\/\.ssh\/|\.ssh\/|[^|;&]*\.env(?:\s|$)|[^|;&]*config\.yaml)/i, detail: "write to a sensitive path" },
  { id: "dangerous.chmod-world", pattern: /\bchmod\s+(?:777|a\+rwx|666)\b/i, detail: "world-writable permissions" },
  { id: "dangerous.sudo-shutdown", pattern: /\b(?:shutdown|reboot|halt|poweroff)\b/i, detail: "system shutdown/reboot" },
]

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Case-insensitive fnmatch over `*`, `?`, and `[...]`/`[!...]` classes. */
export function hermesGlobMatch(pattern: string, value: string): boolean {
  if (typeof pattern !== "string" || pattern === "") return false
  let source = "^"
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!
    if (ch === "*") {
      source += ".*"
    } else if (ch === "?") {
      source += "."
    } else if (ch === "[") {
      const close = pattern.indexOf("]", i + 1)
      if (close === -1 || close === i + 1) {
        source += "\\["
      } else {
        let cls = pattern.slice(i + 1, close)
        if (cls.startsWith("!")) cls = `^${cls.slice(1)}`
        source += `[${cls.replace(/\\/g, "\\\\")}]`
        i = close
      }
    } else {
      source += ch.replace(/[.+^${}()|\\]/g, "\\$&")
    }
  }
  source += "$"
  try {
    return new RegExp(source, "i").test(value)
  } catch {
    return false
  }
}

/** Normalizes a command for matching: trims and collapses whitespace runs. */
export function normalizeHermesCommand(command: string): string {
  return String(command ?? "").replace(/\s+/g, " ").trim()
}

/** Replaces quoted spans with empty quotes so quoted prose does not false-positive positionless rules (A02). */
export function maskQuotedHermesCommand(command: string): string {
  return command.replace(/'[^']*'|"[^"]*"/g, "''")
}

function requestCommand(request: HermesApprovalRequest): { command: string; argv: string[] } {
  const argv = Array.isArray(request.argv) ? request.argv.filter((t): t is string => typeof t === "string") : []
  const command = typeof request.command === "string" && request.command.trim() !== ""
    ? normalizeHermesCommand(request.command)
    : normalizeHermesCommand(argv.join(" "))
  return { command, argv: argv.length > 0 ? argv : command === "" ? [] : [command] }
}

function canonicalToolArgs(request: HermesApprovalRequest): string {
  if (typeof request.argsText === "string" && request.argsText !== "") return request.argsText
  const { argv, command } = requestCommand(request)
  const tool = typeof request.tool === "string" ? request.tool : ""
  if (request.toolArgs !== undefined && isRecord(request.toolArgs)) {
    const parts = Object.keys(request.toolArgs)
      .sort()
      .map((key) => `${key}=${stringifyArg(request.toolArgs![key])}`)
    return `${tool}(${parts.join(",")})`
  }
  if (tool !== "") return command !== "" ? `${tool} ${command}` : tool
  return argv.join(" ")
}

function stringifyArg(value: unknown): string {
  if (typeof value === "string") return value
  if (value === null || value === undefined) return String(value ?? "")
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  try {
    return JSON.stringify(value) ?? ""
  } catch {
    return ""
  }
}

/** Mode resolution (A01): unknown mode warns by falling back to manual; hosted tightening is the caller's min() over this. */
export function resolveHermesApprovalMode(input: unknown): { mode: HermesApprovalMode; unknownMode: boolean } {
  if (typeof input === "string" && (HERMES_APPROVAL_MODES as readonly string[]).includes(input)) {
    return { mode: input as HermesApprovalMode, unknownMode: false }
  }
  return { mode: "manual", unknownMode: input !== undefined }
}

function firstPatternMatch(patterns: readonly HermesCommandPattern[], masked: string, raw: string): HermesCommandPattern | undefined {
  // Positionless hardline/dangerous rules match the quote-masked variant
  // first (A02); the raw string is the fallback so an unquoted payload
  // after a quoted prefix still matches.
  return patterns.find((entry) => entry.pattern.test(masked)) ?? patterns.find((entry) => entry.pattern.test(raw))
}

function toolPolicyAction(raw: HermesToolPolicyValue): HermesToolPolicyAction | undefined {
  const candidate = typeof raw === "string" ? raw : (raw.action ?? raw.effect)
  if (candidate === "allow" || candidate === "ask" || candidate === "deny") return candidate
  return undefined
}

function toolPolicyGlob(raw: HermesToolPolicyValue): string | undefined {
  if (typeof raw !== "object" || raw === null) return undefined
  const glob = raw.argsGlob ?? raw.argumentGlob ?? raw.args ?? raw.glob
  return typeof glob === "string" && glob !== "" ? glob : undefined
}

interface ToolPolicyMatch {
  key: string
  action: HermesToolPolicyAction
}

function strictestToolPolicy(request: HermesApprovalRequest, policy: HermesApprovalsPolicy): ToolPolicyMatch | undefined {
  const tools = policy.tools
  if (tools === undefined || !isRecord(tools)) return undefined
  const tool = typeof request.tool === "string" ? request.tool : ""
  if (tool === "") return undefined
  const canonical = canonicalToolArgs(request)
  const matches: ToolPolicyMatch[] = []
  for (const [key, raw] of Object.entries(tools)) {
    const action = toolPolicyAction(raw)
    if (action === undefined) continue
    if (!hermesGlobMatch(key, tool)) continue
    const glob = toolPolicyGlob(raw)
    if (glob !== undefined && !hermesGlobMatch(glob, canonical)) continue
    matches.push({ key, action })
  }
  if (matches.length === 0) return undefined
  const rank = (action: HermesToolPolicyAction): number => (action === "deny" ? 0 : action === "ask" ? 1 : 2)
  matches.sort((a, b) => rank(a.action) - rank(b.action))
  return matches[0]
}

function anyGlobMatches(globs: readonly string[] | undefined, value: string): string | undefined {
  if (globs === undefined) return undefined
  for (const glob of globs) {
    if (typeof glob === "string" && glob !== "" && hermesGlobMatch(glob, value)) return glob
  }
  return undefined
}

function policyIsInvalid(policy: HermesApprovalsPolicy): boolean {
  if (policy.invalidPolicy === true) return true
  if (policy.deny !== undefined && !Array.isArray(policy.deny)) return true
  if (policy.commandAllowlist !== undefined && !Array.isArray(policy.commandAllowlist)) return true
  if (policy.tools !== undefined && !isRecord(policy.tools)) return true
  if (policy.tools !== undefined && isRecord(policy.tools)) {
    for (const raw of Object.values(policy.tools)) {
      if (toolPolicyAction(raw) === undefined) return true
    }
  }
  return false
}

/**
 * The approval evaluator (pure, dry-run: executes nothing). Order:
 * hardline > invalid-policy fail-closed > deny-globs > per-tool
 * (strictest) > grants/allowlist > preapproved > mode-off/yolo >
 * smart > dangerous > manual prompt. Async only because the injected
 * smart classifier may be async; without one it resolves immediately.
 */
export async function evaluateHermesApproval(
  request: HermesApprovalRequest,
  policy: HermesApprovalsPolicy = {},
  state: HermesApprovalSessionState = {},
  deps: HermesApprovalDeps = {},
): Promise<HermesApprovalVerdict> {
  const { mode } = resolveHermesApprovalMode(state.mode ?? policy.mode)
  const { command, argv } = requestCommand(request)
  const masked = maskQuotedHermesCommand(command)
  const verdict = (kind: HermesApprovalVerdictKind, reason: HermesApprovalReason, detail: string, matched?: string): HermesApprovalVerdict => ({
    verdict: kind,
    reason,
    mode,
    ...(matched !== undefined ? { matched } : {}),
    detail,
  })

  const hardline = firstPatternMatch(HERMES_HARDLINE_PATTERNS, masked, command)
  if (hardline !== undefined) {
    return verdict("deny", "hardline", `hardline floor: ${hardline.detail}`, hardline.id)
  }
  if (policyIsInvalid(policy)) {
    return verdict("deny", "invalid_policy", "approval policy is malformed or unreadable; failing closed")
  }
  const denyGlob = anyGlobMatches(policy.deny, command) ?? anyGlobMatches(policy.deny, argv.join(" "))
  if (denyGlob !== undefined) {
    return verdict("deny", "deny_glob", "command matches a user deny glob", denyGlob)
  }
  const toolMatch = strictestToolPolicy(request, policy)
  if (toolMatch !== undefined) {
    if (toolMatch.action === "deny") return verdict("deny", "per_tool_deny", "per-tool policy denies this call", toolMatch.key)
    if (toolMatch.action === "ask") return verdict("prompt", "per_tool_ask", "per-tool policy asks before this call", toolMatch.key)
    return verdict("allow", "per_tool_allow", "per-tool policy allows this call", toolMatch.key)
  }
  const grant = anyGlobMatches(policy.commandAllowlist, command)
    ?? anyGlobMatches(policy.allowlist, command)
    ?? anyGlobMatches(state.sessionGrants, command)
  if (grant !== undefined) {
    return verdict("allow", "allowlist", "command matches a permanent or session grant", grant)
  }
  if (state.preapproved === true) {
    return verdict("deny", "preapproved", "per-chat preapproved mode: prompt points refuse instantly")
  }
  if (mode === "off") {
    return verdict("allow", "mode_off", "approval mode is off for this session")
  }
  if (state.yolo === true) {
    return verdict("allow", "yolo", "yolo session bypass is active")
  }
  if (mode === "smart") {
    if (deps.smartClassifier === undefined) {
      return verdict("prompt", "smart_unavailable", "smart mode requires an injected classifier; refusing to fake a smart verdict")
    }
    let judged: string
    try {
      judged = await deps.smartClassifier({ command, argv, ...(request.tool !== undefined ? { tool: request.tool } : {}) })
    } catch {
      return verdict("prompt", "smart_unavailable", "smart classifier failed; escalating to a prompt")
    }
    if (judged === "APPROVE") return verdict("allow", "smart_approve", "smart classifier approved")
    if (judged === "DENY") return verdict("deny", "smart_deny", "smart classifier denied")
    const dangerousAfterSmart = firstPatternMatch(HERMES_DANGEROUS_PATTERNS, masked, command)
    return verdict(
      "prompt",
      dangerousAfterSmart !== undefined ? "dangerous" : "manual",
      dangerousAfterSmart !== undefined ? `smart escalated; dangerous pattern: ${dangerousAfterSmart.detail}` : "smart classifier escalated to a prompt",
      dangerousAfterSmart?.id,
    )
  }
  const dangerous = firstPatternMatch(HERMES_DANGEROUS_PATTERNS, masked, command)
  if (dangerous !== undefined) {
    return verdict("prompt", "dangerous", `dangerous pattern: ${dangerous.detail}`, dangerous.id)
  }
  return verdict("prompt", "manual", "manual approval required")
}

/** Dry-run alias matching the Hermes `approvals test` verb semantics (P03): same evaluator, executes nothing. */
export function testHermesApproval(
  request: HermesApprovalRequest,
  policy: HermesApprovalsPolicy = {},
  state: HermesApprovalSessionState = {},
  deps: HermesApprovalDeps = {},
): Promise<HermesApprovalVerdict> {
  return evaluateHermesApproval(request, policy, state, deps)
}

/**
 * Enables per-chat preapproved mode (A08). Refused while a bypass is
 * active (yolo session or mode off): preapproved and bypass cannot
 * coexist, and the refusal is the point - bypass must be turned off
 * first. Never persists anything; the returned state is in-memory.
 */
export function enableHermesPreapproved(
  state: HermesApprovalSessionState = {},
): { ok: true; state: HermesApprovalSessionState } | { ok: false; code: "preapproved_refused_bypass_active"; error: string; hint: string; state: HermesApprovalSessionState } {
  const { mode } = resolveHermesApprovalMode(state.mode)
  if (state.yolo === true || mode === "off") {
    return {
      ok: false,
      code: "preapproved_refused_bypass_active",
      error: "preapproved refused while bypass is active (yolo session or approval mode off)",
      hint: "Turn yolo off and set the approval mode to manual or smart first, then enable preapproved for this chat.",
      state,
    }
  }
  return { ok: true, state: { ...state, preapproved: true } }
}

export function disableHermesPreapproved(state: HermesApprovalSessionState = {}): HermesApprovalSessionState {
  return { ...state, preapproved: false }
}

const EXCLUDED_SUGGEST_SOURCES = new Set(["smart", "yolo", "off", "allowlist", "auto", "preapproved", "pre-approved"])

function suggestSourceOf(entry: HermesApprovalHistoryEntry): string {
  const raw = entry.decisionClass ?? entry.source ?? entry.outcome ?? ""
  return String(raw).trim().toLowerCase()
}

function isUnsafeForSuggest(command: string, deny: readonly string[] | undefined): boolean {
  const masked = maskQuotedHermesCommand(command)
  if (firstPatternMatch(HERMES_HARDLINE_PATTERNS, masked, command) !== undefined) return true
  if (firstPatternMatch(HERMES_DANGEROUS_PATTERNS, masked, command) !== undefined) return true
  return anyGlobMatches(deny, command) !== undefined
}

/**
 * `approvals suggest` (P02): mines prompt-approved history into
 * command_allowlist proposals. Commands whose history class is smart /
 * yolo / off / allowlist are excluded (they were never a user's
 * "always" decision), as are hardline, dangerous-pattern, and
 * deny-glob matches. Pure over the supplied history; writes nothing.
 */
export function suggestHermesAllowlist(
  history: readonly HermesApprovalHistoryEntry[],
  policy: HermesApprovalsPolicy = {},
): HermesSuggestResult {
  const counts = new Map<string, number>()
  let skippedUnsafe = 0
  let skippedExcludedClass = 0
  for (const entry of history) {
    const command = normalizeHermesCommand(typeof entry?.command === "string" ? entry.command : "")
    if (command === "") continue
    if (EXCLUDED_SUGGEST_SOURCES.has(suggestSourceOf(entry))) {
      skippedExcludedClass += 1
      continue
    }
    if (isUnsafeForSuggest(command, policy.deny)) {
      skippedUnsafe += 1
      continue
    }
    counts.set(command, (counts.get(command) ?? 0) + 1)
  }
  const proposals: HermesAllowlistProposal[] = [...counts.entries()]
    .map(([command, count]) => ({ command, count, reason: "prompt-approved-history" as const }))
    .sort((a, b) => b.count - a.count || (a.command < b.command ? -1 : a.command > b.command ? 1 : 0))
  return { proposals, skippedUnsafe, skippedExcludedClass, total: history.length }
}

export function parseHermesApprovalsConfig(input: unknown): HermesApprovalsPolicy {
  if (!isRecord(input)) return {}
  const block = isRecord(input["approvals"]) ? input["approvals"] : input
  const policy: HermesApprovalsPolicy = {}
  if (typeof block["mode"] === "string") policy.mode = block["mode"]
  if (Array.isArray(block["deny"])) policy.deny = block["deny"].filter((d): d is string => typeof d === "string")
  else if (block["deny"] !== undefined) policy.invalidPolicy = true
  if (Array.isArray(block["command_allowlist"])) {
    policy.commandAllowlist = block["command_allowlist"].filter((d): d is string => typeof d === "string")
  } else if (block["command_allowlist"] !== undefined) policy.invalidPolicy = true
  if (isRecord(block["tools"])) policy.tools = block["tools"] as HermesApprovalsPolicy["tools"]
  else if (block["tools"] !== undefined) policy.invalidPolicy = true
  return policy
}

export interface HermesApprovalsFeatureDeps extends HermesApprovalDeps {
  policy?: HermesApprovalsPolicy
  history?: readonly HermesApprovalHistoryEntry[]
}

/**
 * hermes-approvals microlith (services-only, zero tools this wave).
 * Provides `hermes-approvals` with in-memory-only session state
 * (yolo/preapproved never persist). The CLI `approvals test|suggest`
 * verbs and later dispatch funnels evaluate through this service.
 */
export function createHermesApprovalsFeature(deps: HermesApprovalsFeatureDeps = {}): MicroFeature<HermesApprovalsPolicy> {
  const state: HermesApprovalSessionState = { yolo: false, preapproved: false }
  return defineFeature<HermesApprovalsPolicy>({
    name: "hermes-approvals",
    apiVersion: 1,
    provides: ["hermes-approvals"],
    configSchema: { parse: parseHermesApprovalsConfig },
    init(ctx: FeatureContext<HermesApprovalsPolicy>) {
      const policyOf = (): HermesApprovalsPolicy => {
        const fromCtx = isRecord(ctx.config) && Object.keys(ctx.config).length > 0 ? ctx.config : undefined
        return deps.policy ?? fromCtx ?? {}
      }
      const service = {
        evaluate: (request: HermesApprovalRequest, policy?: HermesApprovalsPolicy) =>
          evaluateHermesApproval(request, policy ?? policyOf(), state, deps),
        test: (request: HermesApprovalRequest, policy?: HermesApprovalsPolicy) =>
          testHermesApproval(request, policy ?? policyOf(), state, deps),
        suggest: (history: readonly HermesApprovalHistoryEntry[] = deps.history ?? [], policy?: HermesApprovalsPolicy) =>
          suggestHermesAllowlist(history, policy ?? policyOf()),
        enablePreapproved: () => {
          const enabled = enableHermesPreapproved(state)
          if (enabled.ok) {
            state.preapproved = true
            state.yolo = false
          }
          return enabled.ok ? { ok: true, state: { ...state } } : enabled
        },
        disablePreapproved: () => {
          const next = disableHermesPreapproved(state)
          state.preapproved = next.preapproved
          return { ok: true, state: { ...state } }
        },
        setYolo: (active: boolean) => {
          state.yolo = active === true
          if (state.yolo) state.preapproved = false
          return { ok: true, state: { ...state } }
        },
        state: () => ({ ...state }),
        resolveMode: (input: unknown) => resolveHermesApprovalMode(input),
      }
      ctx.services.set("hermes-approvals", service)
      ctx.log("hermes-approvals ready", {})
      return {}
    },
  })
}
