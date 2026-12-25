// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Wave W10 CLI surface (S6-C01..C71, rows H616-H686): all 71 Hermes
// top-level commands as handlers runHermesCommandsCli(ctx, args) ->
// { code, lines }, following the hermes-auth.ts /
// hermes-substrate.ts ctx pattern (dataDir/env/config/services
// map/applyConfig/prompter deps). The lead wires this into main.ts;
// this module never touches main.ts.
//
// Dispatch model:
// - config/profile/secrets/approvals delegate to the W1 substrate
//   CLI (hermes-substrate.ts); login/logout/auth/model/fallback
//   delegate to the W2 auth CLI (hermes-auth.ts).
// - backup/import run the real zip machinery (hermes-backup.ts).
// - update runs the K07/K08 plan+apply state machine over injected
//   runner/fetcher deps (hermes-startup-update.ts), never spawning.
// - tools list reads the W5 registry names (hermes-tool-registry.ts);
//   enable/disable refuse to the host (the host owns tool claims).
// - completion generates shell completions from the verb table.
// - doctor/status/version/help/setup are intrinsic reports.
// - chat/console/uninstall refuse to the named host surface (the
//   host owns interactive sessions, the REPL-less term surface, and
//   package removal) unless a service dep is wired for them.
// - every other verb dispatches to ctx.services[<key>] (table
//   HERMES_CLI_SERVICE_KEYS below, keys aligned to microlith names
//   where one exists). Absent service or handler refuses BY NAME
//   with code 1; nothing is faked.
// - plugin-provided commands (H940/U45) attach at runtime through
//   ctx.services["hermes-plugin-commands"]: an unknown verb falls
//   through to that record's same-named member.
//
// Secret discipline: a literal secret-looking argv token refuses
// before dispatch without echoing it (same guard as hermes-auth.ts).
// Secrets enter only via the injected TTY prompter dep.

import { existsSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import type { AccountSecretApi } from "../features/account.ts"
import { getActiveHermesProfile } from "../features/hermes-profiles.ts"
import { parseHermesConfig } from "../features/hermes-config-schema.ts"
import { HERMES_TOOL_NAMES } from "../features/hermes-tool-registry.ts"
import { isLiteralTokenLike } from "../features/messenger-token.ts"
import {
  createHermesBackup,
  createHermesQuickSnapshot,
  restoreHermesBackup,
} from "../features/hermes-backup.ts"
import {
  applyHermesUpdatePlan,
  hermesFastVersionReport,
  planHermesUpdate,
  type HermesCommandRunner,
  type HermesUpdateFetcher,
} from "../features/hermes-startup-update.ts"
import type { HermesAuthTransport } from "../features/hermes-auth-flows.ts"
import { runHermesAuthCli, type HermesAuthCliCtx } from "./hermes-auth.ts"
import { runHermesSubstrateCli, type HermesSubstrateCliCtx } from "./hermes-substrate.ts"
import type { HermesApprovalDeps, HermesApprovalHistoryEntry, HermesApprovalSessionState, HermesApprovalsPolicy } from "../features/hermes-approvals.ts"

export interface HermesCommandsCliCtx extends HermesApprovalDeps {
  dataDir: string
  config?: unknown
  env?: NodeJS.ProcessEnv
  home?: string
  keystore?: AccountSecretApi | null
  approvalsPolicy?: HermesApprovalsPolicy
  approvalState?: HermesApprovalSessionState
  approvalHistory?: readonly HermesApprovalHistoryEntry[]
  now?: () => string
  prompter?: { promptSecret: (prompt: string) => Promise<string>; isTTY?: boolean }
  transport?: HermesAuthTransport
  tokenStore?: HermesAuthCliCtx["tokenStore"]
  browser?: { open: (url: string) => Promise<void> }
  pool?: HermesAuthCliCtx["pool"]
  applyConfig?: (hermesBlock: Record<string, unknown>) => Promise<void> | void
  nowMs?: () => number
  /**
   * W1-W9 service map. Keys are microlith names (see
   * HERMES_CLI_SERVICE_KEYS); a service member may be a function
   * taking a call-input object, or a record whose handlers are
   * tried as `<verb>.<sub>`, `<sub>`, then `<verb>`.
   */
  services?: Readonly<Record<string, unknown>>
  version?: string
  installKind?: string
  latestVersion?: string
  updateRunner?: HermesCommandRunner
  updateFetcher?: HermesUpdateFetcher
}

export interface HermesCommandsCliResult {
  code: number
  text: string
  lines: string[]
  config?: Record<string, unknown>
}

export interface HermesServiceCallInput {
  verb: string
  sub?: string
  args: readonly string[]
  dataDir: string
  config?: unknown
  env: NodeJS.ProcessEnv
}

/** The 71 canonical Hermes top-level command names (S6-C01..C71). */
export const HERMES_CLI_VERBS: readonly string[] = [
  "model",
  "moa",
  "fallback",
  "worktree",
  "browser",
  "secrets",
  "egress",
  "migrate",
  "codex-runtime",
  "gateway",
  "lsp",
  "setup",
  "whatsapp",
  "whatsapp-cloud",
  "slack",
  "send",
  "login",
  "logout",
  "auth",
  "status",
  "pause",
  "cron",
  "webhook",
  "peer",
  "portal",
  "kanban",
  "project",
  "hooks",
  "doctor",
  "verify",
  "security",
  "approvals",
  "dump",
  "debug",
  "backup",
  "checkpoints",
  "import",
  "cloud",
  "config",
  "skin",
  "console",
  "pairing",
  "skills",
  "bundles",
  "machines",
  "plugins",
  "curator",
  "pets",
  "clipboard",
  "journey",
  "memory",
  "tools",
  "computer-use",
  "mcp",
  "connectors",
  "sessions",
  "insights",
  "usage",
  "monitoring",
  "vault",
  "update",
  "uninstall",
  "acp",
  "profile",
  "completion",
  "dashboard",
  "webapp",
  "desktop",
  "logs",
  "prompt-size",
  "chat",
]

/** Hermes top-level aliases (7 + the pause pair), resolved before dispatch. */
export const HERMES_CLI_VERB_ALIASES: Readonly<Record<string, string>> = {
  proxy: "gateway",
  resume: "pause",
  learning: "journey",
  "memory-graph": "journey",
  "connector-transfer": "connectors",
  serve: "dashboard",
  gui: "desktop",
}

/**
 * Documented ctx.services keys per verb. Keys match microlith names
 * where a W1-W9 microlith exists (so the lead maps ctx.services
 * straight from the registry); the rest name the service a future
 * wiring must provide under that key.
 */
export const HERMES_CLI_SERVICE_KEYS: Readonly<Record<string, string>> = {
  moa: "hermes-model-catalog",
  worktree: "hermes-worktrees",
  browser: "hermes-browser-supervisor",
  egress: "hermes-sandbox-guards",
  secrets: "hermes-secret-store",
  migrate: "hermes-migrate",
  "codex-runtime": "hermes-codex-runtime",
  gateway: "hermes-gateway-core",
  lsp: "lsp",
  whatsapp: "hermes-platforms",
  "whatsapp-cloud": "hermes-platforms",
  slack: "hermes-platforms",
  send: "hermes-gateway-core",
  portal: "hermes-auth-flows",
  pause: "hermes-cron-engine",
  cron: "hermes-cron-engine",
  webhook: "hermes-webhooks",
  peer: "mesh-pairing",
  kanban: "hermes-kanban",
  project: "hermes-projects",
  hooks: "hermes-hooks",
  verify: "hermes-verify",
  security: "hermes-security",
  dump: "hermes-dump",
  debug: "hermes-debug",
  checkpoints: "hermes-compaction",
  cloud: "hermes-hosted-rooms",
  skin: "hermes-skin",
  pairing: "mesh-pairing",
  skills: "hermes-skills-hub",
  bundles: "hermes-skills-hub",
  machines: "fleet",
  plugins: "hermes-plugins",
  curator: "hermes-skills-curator",
  pets: "hermes-pets",
  clipboard: "desktop-toolkit",
  journey: "hermes-episodic-search",
  memory: "hermes-memory-layers",
  "computer-use": "hermes-computer-use",
  mcp: "hermes-mcp-client",
  connectors: "hermes-relay-bots",
  sessions: "hermes-state-db",
  insights: "hermes-usage-billing",
  usage: "hermes-usage-billing",
  monitoring: "monitor",
  vault: "mesh-vault",
  acp: "hermes-acp",
  dashboard: "hermes-web-dashboard",
  webapp: "hermes-web-dashboard",
  desktop: "hermes-desktop-bridge",
  logs: "hermes-logs",
  "prompt-size": "hermes-prompt-assembly",
  chat: "hermes-chat",
}

const USAGE_VERBS = HERMES_CLI_VERBS.join("|")
const USAGE = [
  `usage: omo-port hermes <${USAGE_VERBS}> ...`,
  "aliases: proxy=gateway resume=pause learning=memory-graph=journey connector-transfer=connectors serve=dashboard gui=desktop",
  "meta: version | help",
  "services: most verbs dispatch to ctx.services (see HERMES_CLI_SERVICE_KEYS); an unwired service refuses by name",
].join("\n")

function result(code: number, lines: string[], config?: Record<string, unknown>): HermesCommandsCliResult {
  return { code, text: lines.join("\n"), lines, ...(config !== undefined ? { config } : {}) }
}

function refusalResult(code: number, line: string): HermesCommandsCliResult {
  return result(code, [line])
}

const SECRET_ARG_REFUSAL = "refused: secret values never travel via CLI arguments; use a TTY prompt or an env:/file:/keystore: ref"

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

function currentVersion(ctx: HermesCommandsCliCtx): string {
  return ctx.version ?? "0.1.0"
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function normalizeServiceResult(value: unknown, verb: string): HermesCommandsCliResult {
  if (typeof value === "string") return result(0, value === "" ? [] : value.split("\n"))
  if (Array.isArray(value)) return result(0, value.map((v) => String(v)))
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>
    if (typeof record["code"] === "number" && typeof record["text"] === "string") {
      const lines = Array.isArray(record["lines"]) ? (record["lines"] as unknown[]).map((v) => String(v)) : (record["text"] as string).split("\n")
      return result(record["code"] as number, lines)
    }
    if (Array.isArray(record["lines"])) return result(0, (record["lines"] as unknown[]).map((v) => String(v)))
    if (record["ok"] === false) {
      const code = typeof record["code"] === "string" ? (record["code"] as string) : "refused"
      const error = typeof record["error"] === "string" ? (record["error"] as string) : `${verb} refused (${code})`
      return result(1, [error])
    }
    if (record["ok"] === true) return result(0, [JSON.stringify(record)])
    return result(0, [JSON.stringify(record)])
  }
  return result(0, [String(value)])
}

type ServiceFn = (input: HermesServiceCallInput) => unknown

async function dispatchToService(ctx: HermesCommandsCliCtx, verb: string, args: readonly string[]): Promise<HermesCommandsCliResult> {
  const key = HERMES_CLI_SERVICE_KEYS[verb]
  if (key === undefined) return refusalResult(1, `${verb} refused: no service key documented for this verb; refused by name`)
  const services = ctx.services ?? {}
  const service = services[key]
  if (service === undefined || service === null) {
    return refusalResult(1, `${verb} refused: service '${key}' not configured (no '${key}' entry in ctx.services); refused by name`)
  }
  const sub = args[0]
  const callInput: HermesServiceCallInput = {
    verb,
    ...(sub !== undefined ? { sub } : {}),
    args,
    dataDir: ctx.dataDir,
    config: ctx.config,
    env: ctx.env ?? process.env,
  }
  if (typeof service === "function") {
    try {
      return normalizeServiceResult(await (service as ServiceFn)(callInput), verb)
    } catch (err) {
      return refusalResult(1, `${verb} refused: service '${key}' failed: ${errText(err)}`)
    }
  }
  if (typeof service !== "object") {
    return refusalResult(1, `${verb} refused: service '${key}' is not callable; refused by name`)
  }
  const record = service as Record<string, unknown>
  const candidates: string[] = []
  if (sub !== undefined && sub !== "") candidates.push(`${verb}.${sub}`, sub)
  candidates.push(verb, "run", "handle")
  for (const name of [...new Set(candidates)]) {
    const member = record[name]
    if (typeof member === "function") {
      try {
        const value = await (member as ServiceFn).call(service, callInput)
        return normalizeServiceResult(value, verb)
      } catch (err) {
        return refusalResult(1, `${verb} refused: service '${key}' handler '${name}' failed: ${errText(err)}`)
      }
    }
  }
  return refusalResult(
    1,
    `${verb} refused: service '${key}' has no handler for subcommand '${sub ?? ""}' (tried ${[...new Set(candidates)].join(", ")}); refused by name`,
  )
}

// ---------------------------------------------------------------------------
// Intrinsic verbs
// ---------------------------------------------------------------------------

function versionVerb(ctx: HermesCommandsCliCtx): HermesCommandsCliResult {
  const report = hermesFastVersionReport({
    version: currentVersion(ctx),
    installDir: ctx.dataDir,
    env: ctx.env ?? process.env,
    ...(ctx.latestVersion !== undefined ? { latestVersion: ctx.latestVersion } : {}),
  })
  return result(0, [
    `hermes version: ${report.version}`,
    `installDir: ${report.installDir}`,
    `installMethod: ${report.installMethod}`,
    `container: ${report.isContainer}`,
    `activeProfile: ${report.activeProfile ?? "(default)"}`,
    `updateStatus: ${report.updateStatus.state}${report.updateStatus.latestVersion !== undefined ? ` latest=${report.updateStatus.latestVersion}` : ""}`,
  ])
}

function doctorVerb(ctx: HermesCommandsCliCtx): HermesCommandsCliResult {
  const lines: string[] = []
  let passed = 0
  const check = (id: string, ok: boolean, detail: string): void => {
    if (ok) passed += 1
    lines.push(`${id}: ${ok ? "ok" : "warn"} - ${detail}`)
  }
  const parsed = parseHermesConfig(ctx.config ?? {})
  check("config", parsed.unknownKeys.length === 0, `hermes config keys-present: ${Object.keys(parsed.config).length}${parsed.unknownKeys.length > 0 ? ` unknown-keys: ${parsed.unknownKeys.join(",")}` : ""}`)
  check("data-dir", existsSync(ctx.dataDir), `dataDir ${ctx.dataDir}${existsSync(ctx.dataDir) ? "" : " missing"}`)
  const hermesHome = join(ctx.dataDir, "hermes")
  check("hermes-home", existsSync(hermesHome), `hermes home ${hermesHome}${existsSync(hermesHome) ? "" : " not provisioned yet"}`)
  const configured = Object.values(HERMES_CLI_SERVICE_KEYS).filter((key) => ctx.services?.[key] !== undefined)
  check("services", true, `${new Set(configured).size} documented service key(s) configured in ctx.services`)
  check("version", true, `version ${currentVersion(ctx)}`)
  lines.push(`ok: ${passed}/5`)
  return result(0, lines)
}

function statusVerb(ctx: HermesCommandsCliCtx): HermesCommandsCliResult {
  let active = "(default)"
  try {
    active = getActiveHermesProfile(ctx.dataDir)
  } catch {
    active = "(unknown)"
  }
  const lines = [
    `hermes status`,
    `version: ${currentVersion(ctx)}`,
    `dataDir: ${ctx.dataDir}`,
    `activeProfile: ${active}`,
  ]
  for (const [verb, key] of Object.entries(HERMES_CLI_SERVICE_KEYS)) {
    void verb
    lines.push(`service ${key}: ${ctx.services?.[key] !== undefined ? "configured" : "absent"}`)
  }
  return result(0, [...new Set(lines)])
}

function setupVerb(ctx: HermesCommandsCliCtx): HermesCommandsCliResult {
  const parsed = parseHermesConfig(ctx.config ?? {})
  const hermesHome = join(ctx.dataDir, "hermes")
  return result(0, [
    `hermes setup (status)`,
    `dataDir: ${ctx.dataDir}`,
    `hermes home: ${hermesHome} (${existsSync(hermesHome) ? "present" : "absent; created on first write"})`,
    `config keys present: ${Object.keys(parsed.config).length}`,
    `version: ${currentVersion(ctx)}`,
    "install wizard: run the host setup surface (`omo-port setup`) for first-run installation; this verb reports Hermes-side readiness only",
  ])
}

function completionVerb(args: readonly string[]): HermesCommandsCliResult {
  const shell = (args[0] ?? "bash").toLowerCase()
  const words = [...HERMES_CLI_VERBS, ...Object.keys(HERMES_CLI_VERB_ALIASES), "version", "help"].join(" ")
  if (shell === "zsh") {
    return result(0, [
      "#compdef omo-port",
      "_omo_port_hermes() {",
      `  local -a verbs=(${words.split(" ").map((w) => `'${w}'`).join(" ")})`,
      '  _describe "hermes command" verbs',
      "}",
      "_omo_port_hermes \"$@\"",
    ])
  }
  if (shell === "fish") {
    return result(0, HERMES_CLI_VERBS.map((v) => `complete -c omo-port -n "__fish_seen_subcommand_from hermes" -a ${v}`))
  }
  return result(0, [
    "_omo_port_hermes() {",
    `  local verbs="${words}"`,
    '  if [[ "${COMP_WORDS[1]}" == "hermes" ]]; then',
    '    COMPREPLY=( $(compgen -W "${verbs}" -- "${COMP_WORDS[COMP_CWORD]}") )',
    "  fi",
    "}",
    "complete -F _omo_port_hermes omo-port",
  ])
}

function toolsVerb(args: readonly string[]): HermesCommandsCliResult {
  const sub = args[0] ?? "list"
  if (sub === "list" || sub === "ls") {
    return result(0, [...HERMES_TOOL_NAMES])
  }
  return refusalResult(
    1,
    `tools ${sub} refused: tool enablement is owned by the host registry (per-feature claims.tools); the hermes tools verb is read-only here and refuses to the host surface by name`,
  )
}

function flagValue(args: readonly string[], names: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? ""
    for (const name of names) {
      if (arg === name) return args[i + 1]
      if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1)
    }
  }
  return undefined
}

function backupVerb(ctx: HermesCommandsCliCtx, args: readonly string[]): HermesCommandsCliResult {
  const nowMs = ctx.nowMs ?? Date.now
  const label = flagValue(args, ["-l", "--label"])
  const keepRaw = flagValue(args, ["-k", "--keep"])
  const keep = keepRaw !== undefined && /^\d+$/.test(keepRaw) ? Number(keepRaw) : undefined
  const routinesPaused = args.includes("--routines-paused")
  if (args.includes("-q") || args.includes("--quick")) {
    const created = createHermesQuickSnapshot({
      dataDir: ctx.dataDir,
      ...(label !== undefined ? { label } : {}),
      ...(keep !== undefined ? { keep } : {}),
      nowMs,
    })
    if (!created.ok) return refusalResult(1, `backup --quick refused: ${created.error}`)
    const lines = [
      `backup quick snapshot: ${created.snapshot.id}${created.snapshot.label !== undefined ? ` (${created.snapshot.label})` : ""}`,
      `files: ${created.snapshot.files.length}`,
    ]
    if (created.pruned.length > 0) lines.push(`pruned: ${created.pruned.join(", ")}`)
    if (routinesPaused) lines.push("routines: paused flag noted (host scheduler owns the pause)")
    return result(0, lines)
  }
  const hermesHome = join(ctx.dataDir, "hermes")
  if (!existsSync(hermesHome)) {
    return refusalResult(1, `backup refused: hermes home '${hermesHome}' not found; nothing to archive`)
  }
  const outputFlag = flagValue(args, ["-o", "--output"])
  const stamp = new Date(nowMs()).toISOString().replace(/[:.]/g, "-")
  const outPath = outputFlag ?? join(ctx.dataDir, "backups", `hermes-backup-${stamp}.zip`)
  const created = createHermesBackup({
    roots: [{ sourceDir: hermesHome, arcPrefix: "hermes" }],
    outPath,
    nowMs,
    deterministic: args.includes("--deterministic"),
  })
  if (!created.ok) {
    const lines = [`backup refused: ${created.code}: ${created.error}`]
    if (created.outPath !== undefined) lines.push(`incomplete archive published: ${created.outPath}`)
    return result(1, lines)
  }
  const lines = [
    `backup: ${created.outPath} (${created.fileCount} files, ${created.totalBytes} bytes)`,
    `manifest: ${created.manifest.files.length} sha256 entr${created.manifest.files.length === 1 ? "y" : "ies"}`,
  ]
  if (created.manifest.skippedSymlinks.length > 0) lines.push(`symlinks skipped: ${created.manifest.skippedSymlinks.length}`)
  if (routinesPaused) lines.push("routines: paused flag noted (host scheduler owns the pause)")
  return result(0, lines)
}

function importVerb(ctx: HermesCommandsCliCtx, args: readonly string[]): HermesCommandsCliResult {
  const zipfile = args.find((arg) => !arg.startsWith("--"))
  if (zipfile === undefined || zipfile === "") {
    return refusalResult(1, "import refused: a backup zipfile path is required")
  }
  const hermesHome = join(ctx.dataDir, "hermes")
  mkdirSync(hermesHome, { recursive: true })
  const restored = restoreHermesBackup({
    zipPath: zipfile,
    destDir: ctx.dataDir,
    force: args.includes("--force") || args.includes("-f"),
    keepHost: args.includes("--keep-host"),
  })
  if (!restored.ok) {
    return refusalResult(1, `import refused: ${restored.code ?? "restore_failed"}: ${restored.error ?? "restore failed"}`)
  }
  const lines = [`import: restored ${restored.restored.length} file(s) from ${zipfile}`]
  if (restored.skipped.length > 0) {
    lines.push(...restored.skipped.map((s) => `skipped: ${s.path} (${s.reason})`))
  }
  if (args.includes("--keep-host")) lines.push("keep-host: host gateway/messaging paths preserved")
  if (args.includes("--messaging-off")) lines.push("messaging-off: noted (host gateway owns messaging state)")
  if (args.includes("--routines-paused")) lines.push("routines-paused: noted (host scheduler owns the pause)")
  return result(0, lines)
}

async function updateVerb(ctx: HermesCommandsCliCtx, args: readonly string[]): Promise<HermesCommandsCliResult> {
  const apply = args.includes("--apply")
  let latestVersion = ctx.latestVersion
  if (args.includes("--check") || !apply) {
    if (latestVersion === undefined && ctx.updateFetcher !== undefined) {
      try {
        latestVersion = await ctx.updateFetcher.fetchLatestVersion()
      } catch {
        latestVersion = undefined
      }
    }
  }
  if (!apply) {
    const plan = planHermesUpdate({
      currentVersion: currentVersion(ctx),
      latestVersion,
      installKind: ctx.installKind,
      deps: { runner: ctx.updateRunner, fetcher: ctx.updateFetcher },
    })
    if (!plan.ok) {
      const lines = [`update refused: ${plan.code}: ${plan.error}`]
      if (plan.remediation !== undefined) lines.push(`remediation: ${plan.remediation}`)
      return result(plan.exitCode, lines)
    }
    const behind = latestVersion !== undefined && plan.targetVersion !== undefined && plan.currentVersion !== plan.targetVersion
    return result(0, [
      `update check: current=${plan.currentVersion}${latestVersion !== undefined ? ` latest=${latestVersion}` : " latest=unknown (no fetcher dep)"}`,
      behind ? "state: behind" : "state: current-or-unknown",
      `stages: ${plan.stages.join(", ")}`,
      "print-only: pass --apply with runner/fetcher deps to execute the pipeline",
    ])
  }
  const plan = planHermesUpdate({
    currentVersion: currentVersion(ctx),
    latestVersion,
    installKind: ctx.installKind,
    deps: { runner: ctx.updateRunner, fetcher: ctx.updateFetcher },
    apply: true,
  })
  if (!plan.ok) {
    const lines = [`update refused: ${plan.code}: ${plan.error}`]
    if (plan.remediation !== undefined) lines.push(`remediation: ${plan.remediation}`)
    return result(plan.exitCode, lines)
  }
  const targetVersion = latestVersion ?? plan.targetVersion
  if (targetVersion === undefined) {
    return refusalResult(2, "update apply refused: no target version known (pass --latest via ctx.latestVersion or configure the fetcher dep); refused by name")
  }
  const applied = await applyHermesUpdatePlan({
    currentVersion: plan.currentVersion,
    targetVersion,
    deps: {
      dataDir: ctx.dataDir,
      runner: ctx.updateRunner,
      fetcher: ctx.updateFetcher,
      nowMs: ctx.nowMs,
      snapshot: () => {
        createHermesQuickSnapshot({ dataDir: ctx.dataDir, label: "pre-update", nowMs: ctx.nowMs })
      },
    },
  })
  if (!applied.ok) return refusalResult(1, `update refused: ${applied.code}: ${applied.error}`)
  return result(0, [
    `update applied: ${applied.receipt.fromVersion} -> ${applied.receipt.toVersion}`,
    ...applied.receipt.stages.map((s) => `stage ${s.name}: ${s.status} - ${s.detail}`),
  ])
}

function hostRefusal(verb: string, hostSurface: string, detail: string): HermesCommandsCliResult {
  return refusalResult(1, `${verb} refused: ${detail}; owned by the host surface (${hostSurface}); refused to host by name`)
}

async function chatVerb(ctx: HermesCommandsCliCtx, args: readonly string[]): Promise<HermesCommandsCliResult> {
  if (ctx.services?.["hermes-chat"] !== undefined) {
    return dispatchToService(ctx, "chat", args)
  }
  return hostRefusal(
    "chat",
    "host TUI session surface (src/tui/index.tsx)",
    "interactive chat sessions are host-owned; this CLI never starts a competing session loop",
  )
}

function consoleVerb(): HermesCommandsCliResult {
  return hostRefusal(
    "console",
    "host term surface (`omo-port term`)",
    "the sandboxed Hermes REPL is not reimplemented as a second REPL surface; drive commands through the host term gateway",
  )
}

function uninstallVerb(): HermesCommandsCliResult {
  return hostRefusal(
    "uninstall",
    "host package manager / installer",
    "removal of the installed port is owned by the host installer that placed it",
  )
}

// ---------------------------------------------------------------------------
// Verb table + dispatch
// ---------------------------------------------------------------------------

export type HermesCommandsVerbHandler = (
  ctx: HermesCommandsCliCtx,
  args: readonly string[],
) => HermesCommandsCliResult | Promise<HermesCommandsCliResult>

function substrateHandler(verb: string): HermesCommandsVerbHandler {
  return async (ctx, args) => {
    const sub = await runHermesSubstrateCli(ctx as HermesSubstrateCliCtx, [verb, ...args])
    return result(sub.code, sub.lines)
  }
}

function authHandler(verb: string): HermesCommandsVerbHandler {
  return async (ctx, args) => {
    const sub = await runHermesAuthCli(ctx as HermesAuthCliCtx, [verb, ...args])
    return result(sub.code, sub.lines, sub.config)
  }
}

function serviceHandler(verb: string): HermesCommandsVerbHandler {
  return (ctx, args) => dispatchToService(ctx, verb, args)
}

async function secretsHandler(ctx: HermesCommandsCliCtx, args: readonly string[]): Promise<HermesCommandsCliResult> {
  const sub = args[0]
  if (sub === "bitwarden" || sub === "onepassword" || sub === "op") {
    return dispatchToService(ctx, "secrets", args)
  }
  const r = await runHermesSubstrateCli(ctx as HermesSubstrateCliCtx, ["secrets", ...args])
  return result(r.code, r.lines)
}

export const HERMES_COMMANDS_VERBS: Readonly<Record<string, HermesCommandsVerbHandler>> = {
  model: authHandler("model"),
  moa: serviceHandler("moa"),
  fallback: authHandler("fallback"),
  worktree: serviceHandler("worktree"),
  browser: serviceHandler("browser"),
  secrets: secretsHandler,
  egress: serviceHandler("egress"),
  migrate: serviceHandler("migrate"),
  "codex-runtime": serviceHandler("codex-runtime"),
  gateway: serviceHandler("gateway"),
  lsp: serviceHandler("lsp"),
  setup: (ctx) => setupVerb(ctx),
  whatsapp: serviceHandler("whatsapp"),
  "whatsapp-cloud": serviceHandler("whatsapp-cloud"),
  slack: serviceHandler("slack"),
  send: serviceHandler("send"),
  login: authHandler("login"),
  logout: authHandler("logout"),
  auth: authHandler("auth"),
  status: (ctx) => statusVerb(ctx),
  pause: serviceHandler("pause"),
  cron: serviceHandler("cron"),
  webhook: serviceHandler("webhook"),
  peer: serviceHandler("peer"),
  portal: serviceHandler("portal"),
  kanban: serviceHandler("kanban"),
  project: serviceHandler("project"),
  hooks: serviceHandler("hooks"),
  doctor: (ctx) => doctorVerb(ctx),
  verify: serviceHandler("verify"),
  security: serviceHandler("security"),
  approvals: substrateHandler("approvals"),
  dump: serviceHandler("dump"),
  debug: serviceHandler("debug"),
  backup: (ctx, args) => backupVerb(ctx, args),
  checkpoints: serviceHandler("checkpoints"),
  import: (ctx, args) => importVerb(ctx, args),
  cloud: serviceHandler("cloud"),
  config: substrateHandler("config"),
  skin: serviceHandler("skin"),
  console: () => consoleVerb(),
  pairing: serviceHandler("pairing"),
  skills: serviceHandler("skills"),
  bundles: serviceHandler("bundles"),
  machines: serviceHandler("machines"),
  plugins: serviceHandler("plugins"),
  curator: serviceHandler("curator"),
  pets: serviceHandler("pets"),
  clipboard: serviceHandler("clipboard"),
  journey: serviceHandler("journey"),
  memory: serviceHandler("memory"),
  tools: (_ctx, args) => toolsVerb(args),
  "computer-use": serviceHandler("computer-use"),
  mcp: serviceHandler("mcp"),
  connectors: serviceHandler("connectors"),
  sessions: serviceHandler("sessions"),
  insights: serviceHandler("insights"),
  usage: serviceHandler("usage"),
  monitoring: serviceHandler("monitoring"),
  vault: serviceHandler("vault"),
  update: (ctx, args) => updateVerb(ctx, args),
  uninstall: () => uninstallVerb(),
  acp: serviceHandler("acp"),
  profile: substrateHandler("profile"),
  completion: (_ctx, args) => completionVerb(args),
  dashboard: serviceHandler("dashboard"),
  webapp: serviceHandler("webapp"),
  desktop: serviceHandler("desktop"),
  logs: serviceHandler("logs"),
  "prompt-size": serviceHandler("prompt-size"),
  chat: (ctx, args) => chatVerb(ctx, args),
}

/**
 * Dispatches one hermes command. The first arg is the verb (one of
 * the 71 canonical names, a documented alias, or the `version` /
 * `help` meta verbs); the rest are its arguments. Lead wiring: call
 * from main.ts runCli with `hermes` stripped, a ctx carrying
 * dataDir/config/env plus services/prompter deps, and print
 * result.text verbatim (exit code = result.code).
 */
export async function runHermesCommandsCli(ctx: HermesCommandsCliCtx, args: readonly string[]): Promise<HermesCommandsCliResult> {
  const rawVerb = args[0]
  if (rawVerb === undefined || rawVerb === "") {
    return result(1, USAGE.split("\n"))
  }
  if (rawVerb === "help" || rawVerb === "--help" || rawVerb === "-h") {
    return result(0, USAGE.split("\n"))
  }
  if (rawVerb === "version" || rawVerb === "--version" || rawVerb === "-V") {
    return versionVerb(ctx)
  }
  if (hasLiteralSecretArg(args.slice(1))) {
    return refusalResult(1, SECRET_ARG_REFUSAL)
  }
  const verb = HERMES_CLI_VERB_ALIASES[rawVerb] ?? rawVerb
  const handler = HERMES_COMMANDS_VERBS[verb]
  if (handler === undefined) {
    // H940: plugin-provided commands attach at runtime via this key.
    const pluginCommands = ctx.services?.["hermes-plugin-commands"]
    if (pluginCommands !== null && typeof pluginCommands === "object") {
      const member = (pluginCommands as Record<string, unknown>)[rawVerb]
      if (typeof member === "function") {
        try {
          const value = await (member as (input: HermesServiceCallInput) => unknown).call(pluginCommands, {
            verb: rawVerb,
            args: args.slice(1),
            dataDir: ctx.dataDir,
            config: ctx.config,
            env: ctx.env ?? process.env,
          })
          return normalizeServiceResult(value, rawVerb)
        } catch (err) {
          return refusalResult(1, `${rawVerb} refused: plugin command handler failed: ${errText(err)}`)
        }
      }
    }
    return result(1, [`unknown hermes command: ${rawVerb}`, ...USAGE.split("\n")])
  }
  return handler(ctx, args.slice(1))
}
