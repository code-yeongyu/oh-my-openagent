#!/usr/bin/env bun
import { existsSync, readFileSync } from "node:fs"
import { createInterface } from "node:readline/promises"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { canonicalAgentDir, resolveOpencodeRoots, resolvePortDataDir } from "../kernel/paths.ts"
import {
  RefusedForeignShimError,
  mergeOpencodeBlockIntoText,
  removeDropInShim,
  upsertPluginSpecIntoText,
  writeOpencodeConfigFile,
} from "../kernel/opencode-config-writer.ts"
import { resolveEffectivePortDataDir } from "../kernel/data-migration.ts"
import { loadDurableConfig } from "../kernel/config.ts"
import { daemonSocketPath } from "../features/device-bootstrap.ts"
import { ensureDeviceKeys, pullNoteSync, pushNoteSync, readE2eeStatus } from "../features/sync-e2ee.ts"
import { findDevice, loadRegistry, upsertDevice } from "../daemon/registry.ts"
import { pendingCount } from "../daemon/queue.ts"
import { wakeDevice, type WakeDeviceOptions, type WakeResult, type WakeRunner, type WakeVia } from "../daemon/wake.ts"
import { startDeviceDaemon } from "../daemon/server.ts"
import { startDoriTimers, type DoriTimersHandle } from "../daemon/dori-timers.ts"
import { startMessengerLoops, type MessengerLoopsHandle } from "../daemon/messenger-loops.ts"
import { runHermesCommandsCli } from "./hermes-commands.ts"
import {
  createBrowserOpener,
  createFetchTransport,
  createHermesTokenStore,
  createTtyPrompter,
} from "./hermes-auth-transport.ts"
import { createDefaultMessengerWatchers } from "../daemon/messenger-live.ts"
import {
  createPushDelivery,
  createWebPushSender,
  pushLastFiredPath,
  type PushDeliveryHandle,
} from "../daemon/push-sender.ts"
import { createPushStore } from "../daemon/push.ts"
import { listLanes } from "../features/dori-lane-store.ts"
import { MESSENGER_PLATFORMS, type MessengerPlatform } from "../features/dori-messenger.ts"
import { dutyTick, hourlyTick, type GhRunner } from "../features/dori-watchers.ts"
import { createTermGatewayPort, type TermGatewayPort, type TermGatewayRunner, type TermWhichFn } from "../features/term-gateway.ts"
import {
  computeDefaultDoctorDeps,
  runDoctor,
  setupPlan,
  updatePlan,
  type DoctorDeps,
  type SetupInput,
} from "../features/lifecycle.ts"
import {
  CLI_SECRET_REFUSAL,
  PHRASE_PROMPT_SUBCOMMANDS,
  SYNC_PHRASE_PROMPT,
  SYNC_SUBCOMMANDS,
  SYNC_TTY_REFUSAL,
  deviceKeyFingerprintFor,
  hasSecretCliArg,
  runSyncCeremony,
  type SyncReadLine,
  type SyncSubcommand,
} from "../features/sync-ceremonies.ts"
import { MESH_JOIN_PROMPT, hasMeshSecretCliArg, runMeshCli } from "./mesh.ts"
import {
  createRealMigratePorts,
  MIGRATE_USAGE,
  resolveDefaultTerminalRunCommand,
  runMigrateCli,
  type MigrateCliDeps,
  type MigrateOpencodeRemoteConfig,
  type MigrateOpencodeRemoteRecordConfig,
  type MigrateRemotesInput,
} from "./migrate.ts"
import { TERM_USAGE, TERM_USAGE_EXIT, runTermCli, type TermCliDeps } from "./term.ts"
import { runDutyCli, type DutyCliDeps } from "./duty.ts"
import { DORI_EXT_COMMANDS, DORI_EXT_USAGE, runDoriExtCli } from "./dori-ext.ts"
import { MIGRATE_EXIT } from "../features/dori-migrate.ts"
import { getLane } from "../features/dori-lane-store.ts"

// Companion CLI for the lifecycle microlith. Pure entry: runCli(argv, deps)
// returns { code, lines }; the import.meta.main guard at the bottom is the
// only place that writes to stdout or exits.

export interface DaemonServeOptions {
  agentDir: string
  port?: number
  status?: boolean
  /** Explicit canonical dataDir; absent derives via resolvePortDataDir. */
  dataDir?: string
  /** Threaded env for dataDir and messenger config resolution. */
  env?: NodeJS.ProcessEnv
  /** Threaded home for dataDir and messenger config resolution. */
  homeDir?: string
}

export interface DaemonServeResult {
  baseUrl: string
  port: number
  socketPath?: string
  lines?: string[]
  close?: () => Promise<void> | void
}

export interface DaemonServeOutcome extends CliResult {
  close?: DaemonServeResult["close"]
}

export type DaemonWakeFn = (opts: WakeDeviceOptions) => WakeResult | Promise<WakeResult>

export interface CliDeps {
  isTTY?: boolean
  stdinIsTTY?: boolean
  doctorDeps?: DoctorDeps
  doctor?: DoctorDeps
  env?: NodeJS.ProcessEnv
  doctorHomeDir?: string
  doctorCwd?: string
  doctorPackageRoot?: string
  doctorRoot?: string
  doctorAssetsDir?: string
  doctorSkillsDir?: string
  doctorConfigPath?: string
  currentVersion?: string
  latestVersion?: string | null
  setupInput?: SetupInput
  setupConfigPath?: string
  setupShimPath?: string
  setupPackageDir?: string
  sources?: SetupInput["sources"]
  syncStateDir?: string
  homeDir?: string
  readLine?: SyncReadLine
  syncAgentDir?: string
  syncTransportDir?: string
  syncRepoDir?: string
  syncAgentId?: string
  syncDeviceID?: string
  syncSpaceId?: string
  syncNotePath?: string
  daemonAgentDir?: string
  daemonDataDir?: string
  daemonServe?: (opts: DaemonServeOptions) => Promise<DaemonServeResult> | DaemonServeResult
  daemonWakeFn?: DaemonWakeFn
  wakeFn?: DaemonWakeFn
  daemonWakeRunner?: WakeRunner
  wakeRunner?: WakeRunner
  daemonWakeUnit?: string
  daemonDeviceID?: string
  meshAgentDir?: string
  meshReadSecretLine?: (prompt: string) => string
  migrateAgentDir?: string
  migrateDataDir?: string
  migrateJournalDir?: string
  migrateRemotes?: MigrateRemotesInput
  migrateFetchFn?: typeof fetch
  migrateTerminalRunCommand?: string
  termPort?: TermGatewayPort
  termRunner?: TermGatewayRunner
  termWhichFn?: TermWhichFn
  termAgentDir?: string
  termDataDir?: string
  dutyDataDir?: string
  dutyDoriRoot?: string
  dutyAgentDir?: string
  dutyGhRunner?: GhRunner
}

export interface CliResult {
  code: number
  lines: string[]
}

const CURRENT_VERSION = "0.1.0"
const TTY_REFUSAL = SYNC_TTY_REFUSAL
export const DAEMON_WAKE_UNIT = "omo-port-session-host.service" as const
export const DAEMON_SUBCOMMANDS = ["serve", "devices", "pair", "wake", "status"] as const
export type DaemonSubcommand = (typeof DAEMON_SUBCOMMANDS)[number]
const USAGE: string[] = [
  "usage: omo-port <command> [options]",
  "commands: doctor [--json] | setup [--dry-run] | update [--apply] | account status | sync enable|approve|recover|ownership|status|push|pull | daemon serve|devices|pair|wake|status | mesh status|pair|join|revoke | term list|run|read|send|wait|kill|remove | duty status|stop|resume | backlog list|decide|drop|import | loop status | migrate [--dry-run] --lane <key> --to <herdr|hc|opencode> | heavy status|start|finish | build pass|handoff|status | agents status | host verify|update|install|uninstall | host service status | crash status | resume status | thread list",
]

function normalizeArgv(argv: string[]): string[] {
  const [first, second] = argv
  const looksLikeRuntime =
    first !== undefined && second !== undefined && (first.includes("/") || first === "bun") && (second.includes("/") || /\.(ts|js|mjs)$/.test(second))
  return looksLikeRuntime ? argv.slice(2) : [...argv]
}

function resolveIsTTY(deps: CliDeps): boolean {
  // Pure default is false (safe refusal); the main guard passes the real TTY state.
  return deps.isTTY ?? deps.stdinIsTTY ?? false
}

// Explicit homeDir wins over env: canonicalAgentDir checks env.HOME and
// the agent dir trio before its home parameter, so strip both here and
// let the home parameter decide. Without homeDir, env decides as usual.
function agentDirFromHome(env: NodeJS.ProcessEnv, homeDir: string | undefined): string {
  if (homeDir) {
    return canonicalAgentDir(
      {
        ...env,
        HOME: undefined,
        OMO_CODING_AGENT_DIR: undefined,
        SENPI_CODING_AGENT_DIR: undefined,
        PI_CODING_AGENT_DIR: undefined,
      },
      homeDir,
    )
  }
  return canonicalAgentDir(env)
}

function resolveDoctorDeps(deps: CliDeps): DoctorDeps {
  // Real probes by default (staged skills counted on disk, engine locator
  // candidates existence-checked, durable config parsed when present);
  // injected doctorDeps still win field-by-field for tests. Env defaults
  // to process.env here so sandbox HOME threading reaches the probes.
  const computed = computeDefaultDoctorDeps({
    homeDir: deps.doctorHomeDir ?? deps.homeDir,
    env: deps.env ?? process.env,
    cwd: deps.doctorCwd,
    packageRoot: deps.doctorPackageRoot ?? deps.doctorRoot,
    assetsDir: deps.doctorAssetsDir,
    skillsDir: deps.doctorSkillsDir,
    configPath: deps.doctorConfigPath,
  })
  return { ...computed, ...(deps.doctorDeps ?? deps.doctor ?? {}) }
}

type SetupInputShape = { sources: SetupInput["sources"] }

function resolveSetupInput(deps: CliDeps): SetupInputShape {
  if (deps.setupInput) return deps.setupInput
  if (deps.sources) return { sources: deps.sources }
  return { sources: { accounts: true, models: true, skills: true, mcp: true } }
}

// Absolute directory of this package, used as the plugin spec written by
// setup. Works from the src layout (src/cli/main.ts) and from the built
// bundle (dist/cli.js): walk up to the package.json naming this package.
function resolveSetupPackageDir(deps: CliDeps): string {
  if (deps.setupPackageDir) return resolve(deps.setupPackageDir)
  const here = dirname(fileURLToPath(import.meta.url))
  let dir = here
  for (let depth = 0; depth < 5; depth += 1) {
    const candidate = join(dir, "package.json")
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { name?: unknown }
        if (parsed.name === "@oh-my-opencode/omo-opencode-port") return dir
      } catch {
        // A malformed package.json is not this package root; keep walking.
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return here.split(/[\\/]+/).at(-1) === "dist" ? dirname(here) : resolve(here, "..", "..")
}

// Global OpenCode config target for setup: an existing opencode.json
// wins, then an existing opencode.jsonc, otherwise opencode.json is the
// file to create. An explicit setupConfigPath dep beats resolution.
function resolveSetupConfigPath(deps: CliDeps): string {
  if (deps.setupConfigPath) return resolve(deps.setupConfigPath)
  const roots = resolveOpencodeRoots(deps.env ?? process.env, deps.homeDir ?? deps.doctorHomeDir)
  const jsonPath = join(roots.config, "opencode.json")
  if (existsSync(jsonPath)) return jsonPath
  const jsoncPath = join(roots.config, "opencode.jsonc")
  if (existsSync(jsoncPath)) return jsoncPath
  return jsonPath
}

// Drop-in shim location: <config dir>/plugin/omo-port.js. An explicit
// setupShimPath dep wins; with only a setupConfigPath override the shim
// sits beside that config file.
function resolveSetupShimPath(deps: CliDeps): string {
  if (deps.setupShimPath) return resolve(deps.setupShimPath)
  if (deps.setupConfigPath) return join(dirname(resolve(deps.setupConfigPath)), "plugin", "omo-port.js")
  const roots = resolveOpencodeRoots(deps.env ?? process.env, deps.homeDir ?? deps.doctorHomeDir)
  return join(roots.config, "plugin", "omo-port.js")
}

// Real (non-dry-run) setup install stage: write this package directory
// into the global config "plugin" array as a single spec entry
// (plugin: [<packageDir>]), then remove our drop-in shim so
// the plugin does not activate twice. A foreign shim is left in place
// with a warning line; the spec entry is still written.
function runSetupInstall(deps: CliDeps): string[] {
  const configPath = resolveSetupConfigPath(deps)
  const packageDir = resolveSetupPackageDir(deps)
  const result = writeOpencodeConfigFile(configPath, (text) =>
    upsertPluginSpecIntoText(text, packageDir, { matchValues: [packageDir, "@oh-my-opencode/omo-opencode-port"] }),
  )
  const lines: string[] = [
    result.changed ? `setup install config: ${configPath}` : `setup install config unchanged: ${configPath}`,
    result.backupPath !== undefined ? `setup install backup: ${result.backupPath}` : "setup install backup: none",
  ]
  const shimPath = resolveSetupShimPath(deps)
  try {
    const removed = removeDropInShim(shimPath)
    lines.push(removed ? `setup install shim removed: ${shimPath}` : `setup install shim absent: ${shimPath}`)
  } catch (error) {
    if (error instanceof RefusedForeignShimError) {
      lines.push(
        `setup install shim warning: foreign shim preserved at ${shimPath}; double-activation risk if it loads this plugin (spec entry still written)`,
      )
    } else {
      lines.push(`setup install shim warning: could not remove shim at ${shimPath}: ${errorLine(error)} (spec entry still written)`)
    }
  }
  return lines
}

function resolveSyncAgentDir(deps: CliDeps, flags: ReadonlyMap<string, string>): string {
  return (
    flags.get("agent-dir") ??
    deps.syncAgentDir ??
    deps.syncStateDir ??
    agentDirFromHome(deps.env ?? process.env, deps.homeDir)
  )
}

function resolveDaemonAgentDir(deps: CliDeps, flags: ReadonlyMap<string, string>): string {
  return (
    flagValue(flags, "agent-dir") ??
    deps.daemonAgentDir ??
    deps.syncAgentDir ??
    deps.syncStateDir ??
    agentDirFromHome(deps.env ?? process.env, deps.homeDir)
  )
}

function daemonServeOptions(deps: CliDeps, agentDir: string, port: number | undefined, status: boolean): DaemonServeOptions {
  return {
    agentDir,
    port,
    status,
    ...(deps.daemonDataDir !== undefined ? { dataDir: deps.daemonDataDir } : {}),
    ...(deps.env !== undefined ? { env: deps.env } : {}),
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
  }
}

function errorLine(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  const oneLine = raw.replace(/\s+/g, " ").trim().slice(0, 200)
  return oneLine === "" ? "unknown error" : oneLine
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { then?: unknown }).then === "function"
  )
}

function parseDaemonPort(flags: ReadonlyMap<string, string>): number | undefined {
  const raw = flagValue(flags, "port")
  if (raw === undefined) return undefined
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error("port must be an integer in 0..65535")
  }
  return port
}

function formatDaemonServeLines(result: DaemonServeResult, agentDir: string, status: boolean): string[] {
  return [
    "daemon serve: listening",
    `daemon baseUrl: ${result.baseUrl}`,
    `daemon port: ${result.port}`,
    `daemon agentDir: ${agentDir}`,
    `daemon socket: ${result.socketPath ?? daemonSocketPath(agentDir)}`,
    ...(status ? ["daemon serve status: requested"] : []),
  ]
}

function daemonServePendingLines(agentDir: string, port: number | undefined, status: boolean): string[] {
  return [
    "daemon serve: starting",
    ...(port !== undefined ? [`daemon port: ${port}`] : []),
    `daemon agentDir: ${agentDir}`,
    `daemon socket: ${daemonSocketPath(agentDir)}`,
    ...(status ? ["daemon serve status: requested"] : []),
  ]
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Messenger daemon config resolution (opt-in): the loops parser reads the
// platforms.<p>.{tokenRef,ownerIds,channels} shape (see
// parseDoriMessengerConfig); the section may live at the durable top level
// ("dori-messenger" or "messenger") or inside the freeform [opencode]
// block. Enabled means an explicit true: section.enabled === true (all
// platforms), section.enabled.<platform> === true, or
// section.platforms.<platform>.enabled === true. Anything else is off.
function resolveMessengerDaemonConfig(durable: Record<string, unknown>): {
  config?: Record<string, unknown>
  enabled: boolean | Partial<Record<MessengerPlatform, boolean>>
} {
  const opencodeBlock = isRecordValue(durable["opencode"]) ? durable["opencode"] : undefined
  const sectionRaw =
    durable["dori-messenger"] ?? durable["messenger"] ?? opencodeBlock?.["dori-messenger"] ?? opencodeBlock?.["messenger"]
  const section = isRecordValue(sectionRaw) ? sectionRaw : undefined
  if (section === undefined) return { enabled: false }
  const enabledRaw = section["enabled"]
  if (enabledRaw === true) return { config: section, enabled: true }
  const perPlatform: Partial<Record<MessengerPlatform, boolean>> = {}
  if (isRecordValue(enabledRaw)) {
    for (const platform of MESSENGER_PLATFORMS) {
      if (enabledRaw[platform] === true) perPlatform[platform] = true
    }
    return { config: section, enabled: perPlatform }
  }
  const platformsRaw = section["platforms"]
  if (isRecordValue(platformsRaw)) {
    for (const platform of MESSENGER_PLATFORMS) {
      const platformRaw = platformsRaw[platform]
      if (isRecordValue(platformRaw) && platformRaw["enabled"] === true) perPlatform[platform] = true
    }
  }
  return { config: section, enabled: perPlatform }
}

async function defaultDaemonServe(opts: DaemonServeOptions): Promise<DaemonServeResult> {
  const lines: string[] = []
  const env = opts.env ?? process.env
  // DataDir move wiring: copy-migrate before timers/messenger start so
  // every consumer below (timers, messenger loops, daemon routes) shares
  // the one effective dir. Trio setups noop same-dir; failures fall back
  // to the legacy dir with a line in the serve output, never a throw.
  let dataDir: string
  try {
    dataDir = (
      await resolveEffectivePortDataDir({
        agentDir: opts.agentDir,
        env,
        home: opts.homeDir,
        explicitDataDir: opts.dataDir,
        log: (msg) => {
          lines.push(msg)
        },
      })
    ).dataDir
  } catch {
    dataDir = resolvePortDataDir({
      explicit: opts.dataDir,
      env,
      home: opts.homeDir,
      agentDir: opts.agentDir,
    })
  }
  const durable = await loadDurableConfig({
    cwd: opts.agentDir,
    env: opts.env ?? process.env,
    ...(opts.homeDir !== undefined ? { home: opts.homeDir } : {}),
  }).catch(() => ({}))
  // Web Push delivery (gap 3): env-ref VAPID sender plus persisted dedupe,
  // observed on duty ticks so a lane entering waiting/ready notifies every
  // stored subscription. Values stay in env; only posture is reported.
  let pushDelivery: PushDeliveryHandle | undefined
  try {
    const durableRecord = durable as Record<string, unknown>
    const opencodeBlock = isRecordValue(durableRecord["opencode"]) ? durableRecord["opencode"] : undefined
    const pushSectionRaw = isRecordValue(durableRecord["push"])
      ? durableRecord["push"]
      : opencodeBlock !== undefined && isRecordValue(opencodeBlock["push"])
        ? opencodeBlock["push"]
        : undefined
    const pushSection = isRecordValue(pushSectionRaw) ? pushSectionRaw : undefined
    const vapidName = (field: string): string | undefined => {
      const value = pushSection?.[field]
      return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
    }
    const pushStore = createPushStore(opts.agentDir, { dataDir })
    const webPushSender = createWebPushSender({
      env,
      vapidEnvNames: {
        ...(vapidName("vapidPublicKeyEnv") !== undefined ? { publicKeyEnv: vapidName("vapidPublicKeyEnv") } : {}),
        ...(vapidName("vapidPrivateKeyEnv") !== undefined ? { privateKeyEnv: vapidName("vapidPrivateKeyEnv") } : {}),
        ...(vapidName("vapidSubjectEnv") !== undefined ? { subjectEnv: vapidName("vapidSubjectEnv") } : {}),
      },
    })
    pushDelivery = createPushDelivery({
      store: pushStore,
      sender: webPushSender,
      vapidConfigured: webPushSender.vapidConfigured,
      lastFiredPath: pushLastFiredPath(dataDir),
    })
    lines.push(
      `push delivery: ${webPushSender.vapidConfigured ? "vapid configured" : "vapid not configured"} subscriptions=${pushDelivery.status().subscriptions}`,
    )
  } catch (error) {
    lines.push(`push delivery unavailable: ${errorLine(error)}`)
  }
  let timers: DoriTimersHandle | undefined
  let messengerLoops: MessengerLoopsHandle | undefined
  try {
    timers = startDoriTimers({
      agentDir: opts.agentDir,
      dataDir,
      watchers: {
        dutyTick: async (deps) => {
          const result = await dutyTick({ ...deps, dataDir })
          if (pushDelivery !== undefined) {
            try {
              const lanes = listLanes(join(dataDir, "dori")).lanes
              await pushDelivery.observeTransitions(
                lanes.map((lane) => ({ key: lane.key, status: lane.status })),
                deps.now,
              )
            } catch {
              // Push observation is best effort; the tick already succeeded.
            }
          }
          return result
        },
        hourlyTick: (deps) => hourlyTick({ ...deps, dataDir }),
      },
    })
    lines.push("dori timers: running")
  } catch (error) {
    lines.push(`dori timers unavailable: ${errorLine(error)}`)
  }
  try {
    const messengerConfig = resolveMessengerDaemonConfig(durable)
    const liveWatchers = createDefaultMessengerWatchers({
      env,
      fetchFn: fetch,
      ...(messengerConfig.config !== undefined ? { config: messengerConfig.config } : {}),
    })
    for (const entry of liveWatchers.summary) lines.push(`messenger live: ${entry}`)
    messengerLoops = startMessengerLoops({
      agentDir: opts.agentDir,
      dataDir,
      ...(messengerConfig.config !== undefined ? { config: messengerConfig.config } : {}),
      enabled: messengerConfig.enabled,
      fetchFn: fetch,
      watchRunners: liveWatchers.watchRunners,
      presencePorts: liveWatchers.presencePorts,
    })
    const status = messengerLoops.status()
    const active = MESSENGER_PLATFORMS.filter((platform) => status.platforms[platform].mode !== "not_configured")
    lines.push(
      active.length > 0
        ? `messenger loops: running (${active.map((platform) => `${platform}=${status.platforms[platform].mode}`).join(", ")})`
        : "messenger loops: not_configured (opt-in)",
    )
  } catch (error) {
    messengerLoops = undefined
    lines.push(`messenger loops unavailable: ${errorLine(error)}`)
  }
  const handle = await startDeviceDaemon({
    agentDir: opts.agentDir,
    dataDir,
    ...(opts.port !== undefined ? { port: opts.port } : {}),
    ...(timers !== undefined ? { timers } : {}),
    ...(messengerLoops !== undefined ? { messenger: messengerLoops } : {}),
    ...(pushDelivery !== undefined ? { push: pushDelivery } : {}),
  })
  return {
    baseUrl: handle.baseUrl,
    port: handle.port,
    socketPath: handle.socketPath ?? daemonSocketPath(opts.agentDir),
    lines,
    close: async () => {
      try {
        messengerLoops?.stop()
      } catch {
        // Messenger stop is best effort; the daemon close below still runs.
      }
      try {
        timers?.stop()
      } catch {
        // Timer stop is best effort; the daemon close below still runs.
      }
      await handle.close()
    },
  }
}

/**
 * Async serve path used by the real main guard (and tests with a fake
 * daemonServe). runCli stays sync: its serve branch only starts an injected
 * hook without awaiting it; this helper awaits the hook, formats the
 * baseUrl/socket lines, and hands back close() for signal shutdown.
 */
export async function runDaemonServeCli(deps: CliDeps, argsAfterServe: readonly string[]): Promise<DaemonServeOutcome> {
  if (hasSecretCliArg(argsAfterServe)) return { code: 1, lines: [CLI_SECRET_REFUSAL] }
  const { flags } = parseTransferArgs(argsAfterServe)
  const agentDir = resolveDaemonAgentDir(deps, flags)
  const status = argsAfterServe.includes("--status")
  let port: number | undefined
  try {
    port = parseDaemonPort(flags)
  } catch (error) {
    return { code: 1, lines: [`daemon serve: refused; ${errorLine(error)}`] }
  }
  const serveFn = deps.daemonServe ?? defaultDaemonServe
  try {
    const result = await serveFn(daemonServeOptions(deps, agentDir, port, status))
    return { code: 0, lines: [...formatDaemonServeLines(result, agentDir, status), ...(result.lines ?? [])], close: result.close }
  } catch (error) {
    return { code: 1, lines: [`daemon serve: refused; ${errorLine(error)}`] }
  }
}

function runDaemonServe(argsAfterServe: readonly string[], deps: CliDeps): CliResult {
  const { flags } = parseTransferArgs(argsAfterServe)
  const agentDir = resolveDaemonAgentDir(deps, flags)
  const status = argsAfterServe.includes("--status")
  let port: number | undefined
  try {
    port = parseDaemonPort(flags)
  } catch (error) {
    return { code: 1, lines: [`daemon serve: refused; ${errorLine(error)}`] }
  }
  if (!deps.daemonServe) {
    // Pure runCli never binds a real server; the main guard serves for real.
    return { code: 0, lines: daemonServePendingLines(agentDir, port, status) }
  }
  try {
    const maybe = deps.daemonServe(daemonServeOptions(deps, agentDir, port, status))
    if (isThenable(maybe)) {
      // Fire-and-forget in the sync path; runDaemonServeCli awaits for real.
      void Promise.resolve(maybe).then(
        () => {},
        () => {},
      )
      return { code: 0, lines: daemonServePendingLines(agentDir, port, status) }
    }
    return { code: 0, lines: [...formatDaemonServeLines(maybe, agentDir, status), ...(maybe.lines ?? [])] }
  } catch (error) {
    return { code: 1, lines: [`daemon serve: refused; ${errorLine(error)}`] }
  }
}

function runDaemonDevices(deps: CliDeps, flags: ReadonlyMap<string, string>): CliResult {
  const agentDir = resolveDaemonAgentDir(deps, flags)
  try {
    const devices = loadRegistry(agentDir)
    if (devices.length === 0) return { code: 0, lines: ["no devices enrolled"] }
    return {
      code: 0,
      lines: devices.map(
        (device) =>
          `deviceID: ${device.deviceID} name: ${device.name ?? "-"} host: ${device.host ?? "-"} lastSeen: ${device.lastSeenAt ?? device.enrolledAt}`,
      ),
    }
  } catch (error) {
    return { code: 1, lines: [`daemon devices: refused; ${errorLine(error)}`] }
  }
}

function runDaemonStatus(deps: CliDeps, flags: ReadonlyMap<string, string>): CliResult {
  const agentDir = resolveDaemonAgentDir(deps, flags)
  const socketPath = daemonSocketPath(agentDir)
  try {
    const devices = loadRegistry(agentDir).length
    const queued = pendingCount(agentDir)
    const present = existsSync(socketPath)
    return {
      code: 0,
      lines: [
        `daemonPresent: ${present}`,
        `daemon socket: ${socketPath}`,
        `daemon devices: ${devices}`,
        `daemon queue pending: ${queued}`,
      ],
    }
  } catch (error) {
    return { code: 1, lines: [`daemon status: refused; ${errorLine(error)}`] }
  }
}

function runDaemonPair(argsAfterPair: readonly string[], deps: CliDeps, isTTY: boolean): CliResult {
  if (!isTTY) return { code: 1, lines: [SYNC_TTY_REFUSAL] }
  const { positional, flags } = parseTransferArgs(argsAfterPair)
  const agentDir = resolveDaemonAgentDir(deps, flags)
  const deviceID = flagValue(flags, "device", "device-id") ?? deps.daemonDeviceID ?? positional
  const name = flagValue(flags, "name")
  const host = flagValue(flags, "host")
  try {
    const stored = ensureDeviceKeys(agentDir, deviceID)
    const fingerprint = deviceKeyFingerprintFor(stored)
    const now = new Date().toISOString()
    upsertDevice(agentDir, {
      deviceID: stored.deviceID,
      enrolledAt: now,
      pubkey: fingerprint,
      lastSeenAt: now,
      ...(name !== undefined ? { name } : {}),
      ...(host !== undefined ? { host } : {}),
    })
    return {
      code: 0,
      lines: [
        "daemon pair: paired",
        `deviceID: ${stored.deviceID}`,
        `device key fingerprint (enrollment pin; transport encryption via sync push/pull): ${fingerprint}`,
        ...(name !== undefined ? [`daemon pair name: ${name}`] : []),
        ...(host !== undefined ? [`daemon pair host: ${host}`] : []),
      ],
    }
  } catch (error) {
    return { code: 1, lines: [`daemon pair: refused; ${errorLine(error)}`] }
  }
}

function runDaemonWake(argsAfterWake: readonly string[], deps: CliDeps, isTTY: boolean): CliResult {
  if (!isTTY) return { code: 1, lines: [SYNC_TTY_REFUSAL] }
  const { positional, flags } = parseTransferArgs(argsAfterWake)
  const target = flagValue(flags, "target") ?? positional
  if (target === undefined || target === "") {
    return { code: 1, lines: ["daemon wake: refused; deviceID or host required"] }
  }
  const agentDir = resolveDaemonAgentDir(deps, flags)
  const requestedVia = flagValue(flags, "via")
  if (requestedVia !== undefined && requestedVia !== "systemd" && requestedVia !== "ssh" && requestedVia !== "wol") {
    return { code: 1, lines: ["daemon wake: refused; via must be systemd, ssh, or wol"] }
  }
  let deviceID: string | undefined
  let deviceHost: string | undefined
  try {
    const devices = loadRegistry(agentDir)
    const device = findDevice(agentDir, target) ?? devices.find((entry) => entry.host === target)
    deviceID = device?.deviceID
    deviceHost = device?.host
  } catch (error) {
    return { code: 1, lines: [`daemon wake: refused; ${errorLine(error)}`] }
  }
  const unit = flagValue(flags, "unit") ?? deps.daemonWakeUnit ?? DAEMON_WAKE_UNIT
  const via: WakeVia = (requestedVia as WakeVia | undefined) ?? (deviceHost !== undefined ? "ssh" : deviceID !== undefined ? "systemd" : "ssh")
  const mac = flagValue(flags, "mac")
  const wakeOpts: WakeDeviceOptions = {
    via,
    unit,
    ...(via === "ssh" ? { host: deviceHost ?? target } : {}),
    ...(via === "wol" && mac !== undefined ? { mac } : {}),
  }
  const deviceLines = [
    ...(deviceID !== undefined ? [`deviceID: ${deviceID}`] : []),
    `daemon wake target: ${target}`,
    `daemon wake via: ${via}`,
    `daemon wake unit: ${unit}`,
  ]
  try {
    const wakeFn = deps.daemonWakeFn ?? deps.wakeFn
    const maybe = wakeFn
      ? wakeFn(wakeOpts)
      : wakeDevice({ ...wakeOpts, runner: deps.daemonWakeRunner ?? deps.wakeRunner })
    if (isThenable(maybe)) {
      // Async wake (real wakeDevice / fake runner): the runner side effect
      // starts synchronously; the sync CLI reports dispatch, the async
      // result detail is not available without awaiting.
      void Promise.resolve(maybe).then(
        () => {},
        () => {},
      )
      return { code: 0, lines: ["daemon wake: dispatched", ...deviceLines] }
    }
    return {
      code: maybe.ok ? 0 : 1,
      lines: [`daemon wake: ${maybe.ok ? "woken" : "refused"}`, ...deviceLines, `daemon wake detail: ${maybe.detail}`],
    }
  } catch (error) {
    return { code: 1, lines: [`daemon wake: refused; ${errorLine(error)}`] }
  }
}

interface TransferArgs {
  positional?: string
  flags: Map<string, string>
}

function parseTransferArgs(args: readonly string[]): TransferArgs {
  const flags = new Map<string, string>()
  let positional: string | undefined
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] ?? ""
    if (!token.startsWith("--")) {
      positional ??= token
      continue
    }
    const body = token.slice(2)
    const eq = body.indexOf("=")
    const name = (eq >= 0 ? body.slice(0, eq) : body).toLowerCase()
    const value = eq >= 0 ? body.slice(eq + 1) : args[index + 1]
    if (value !== undefined && !value.startsWith("--")) index += eq >= 0 ? 0 : 1
    if (value !== undefined) flags.set(name, value)
  }
  return { positional, flags }
}

function flagValue(flags: ReadonlyMap<string, string>, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = flags.get(name)
    if (value !== undefined && value !== "") return value
  }
  return undefined
}

// Encrypted file-transport transfer (sync-e2ee). TTY-gated like the
// ceremonies: push/pull never run without a TTY. The sync engine boundary
// in sync-e2ee.ts keeps this synchronous entry point honest.
function runSyncTransfer(sub: "push" | "pull", argsAfterSub: readonly string[], deps: CliDeps, isTTY: boolean): CliResult {
  if (!isTTY) return { code: 1, lines: [SYNC_TTY_REFUSAL] }
  const { positional, flags } = parseTransferArgs(argsAfterSub)
  const agentDir = resolveSyncAgentDir(deps, flags)
  const transportDir =
    flagValue(flags, "transport", "transport-dir") ?? deps.syncTransportDir ?? process.env.OMO_SYNC_TRANSPORT_DIR ?? join(agentDir, "sync-transport")
  const agentId = flagValue(flags, "agent", "agent-id") ?? deps.syncAgentId ?? "default"
  const repoDir = flagValue(flags, "repo", "repo-dir") ?? deps.syncRepoDir ?? join(agentDir, "memory", "agents", agentId, "repo")
  const deviceID = flagValue(flags, "device", "device-id") ?? deps.syncDeviceID
  try {
    if (sub === "push") {
      const path = flagValue(flags, "path", "note") ?? positional ?? deps.syncNotePath
      if (!path) return { code: 1, lines: ["sync push: refused; note path required (positional, --path, or syncNotePath dep)"] }
      const result = pushNoteSync({
        agentDir, transportDir, repoDir, path,
        deviceID, spaceId: flagValue(flags, "space", "space-id") ?? deps.syncSpaceId,
      })
      return {
        code: 0,
        lines: [
          "sync push: pushed (e2ee file transport)",
          `sync path: ${result.path}`,
          `sync sha256: ${result.sha256}`,
          `sync recipients: ${result.recipients.join(",")}`,
          `sync space: ${result.spaceId}`,
        ],
      }
    }
    const result = pullNoteSync({ agentDir, transportDir, repoDir, deviceID })
    return {
      code: 0,
      lines: [
        "sync pull: pulled (e2ee file transport)",
        `sync path: ${result.path}`,
        `sync sha256: ${result.sha256}`,
        `sync sender: ${result.senderID}`,
        `sync space: ${result.spaceId}`,
      ],
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { code: 1, lines: [`sync ${sub}: refused; ${message}`] }
  }
}

// Migrate CLI wiring (async entry only; the sync runCli below never fakes a
// run). Lane records carry no stored backend kind, so resolveLaneKind maps a
// lane with a sessionID to "opencode" (the local host session it points at)
// and declines (undefined) otherwise, which sends runMigrateCli down its
// honest lane-not-found exit. Delivery uses the real ports from
// createRealMigratePorts: opencode targets go through the configured remote
// HTTP prompt API and hc/herdr targets through a term-gateway port built
// from the injected term runner/which-fn when present. Remotes come from
// deps.migrateRemotes when injected, otherwise from the durable config
// (see resolveMigrateRemotes); none found means an honest no-remote probe.
function pickMigrateRemoteFields(entry: Record<string, unknown>): MigrateOpencodeRemoteRecordConfig {
  const out: MigrateOpencodeRemoteRecordConfig = {}
  if (typeof entry["kind"] === "string" && entry["kind"] !== "") out.kind = entry["kind"]
  if (typeof entry["baseUrl"] === "string" && entry["baseUrl"] !== "") out.baseUrl = entry["baseUrl"]
  if (typeof entry["url"] === "string" && entry["url"] !== "") out.url = entry["url"]
  if (typeof entry["headersEnv"] === "string" && entry["headersEnv"] !== "") out.headersEnv = entry["headersEnv"]
  if (typeof entry["passwordEnv"] === "string" && entry["passwordEnv"] !== "") out.passwordEnv = entry["passwordEnv"]
  if (typeof entry["username"] === "string" && entry["username"] !== "") out.username = entry["username"]
  return out
}

function normalizeMigrateRemotesValue(raw: unknown): MigrateRemotesInput | undefined {
  if (Array.isArray(raw)) {
    const out: MigrateOpencodeRemoteConfig[] = []
    raw.forEach((entry, index) => {
      if (!isRecordValue(entry)) return
      const name = typeof entry["name"] === "string" && entry["name"].trim() !== "" ? entry["name"] : `remote-${index + 1}`
      out.push({ name, ...pickMigrateRemoteFields(entry) })
    })
    return out
  }
  if (isRecordValue(raw)) {
    const out: Record<string, MigrateOpencodeRemoteRecordConfig> = {}
    for (const [name, entry] of Object.entries(raw)) {
      if (isRecordValue(entry)) out[name] = pickMigrateRemoteFields(entry)
    }
    return out
  }
  return undefined
}

// Migrate remotes resolution, first remotes value found wins, in order:
// 1. top-level "remote-exec".remotes
// 2. [opencode] block "remote-exec".remotes
// 3. top-level "migrate".remotes
// 4. [opencode].migrate.remotes
// Shape is MigrateRemotesInput (array of {name,kind,baseUrl,headersEnv} or
// a record of the same without name). None found returns [].
function resolveMigrateRemotes(durable: Record<string, unknown>): MigrateRemotesInput {
  const opencodeBlock = isRecordValue(durable["opencode"]) ? durable["opencode"] : undefined
  const remoteExec = isRecordValue(durable["remote-exec"]) ? durable["remote-exec"] : undefined
  const opencodeRemoteExec =
    opencodeBlock !== undefined && isRecordValue(opencodeBlock["remote-exec"]) ? opencodeBlock["remote-exec"] : undefined
  const migrateBlock = isRecordValue(durable["migrate"]) ? durable["migrate"] : undefined
  const opencodeMigrate =
    opencodeBlock !== undefined && isRecordValue(opencodeBlock["migrate"]) ? opencodeBlock["migrate"] : undefined
  const candidates: unknown[] = [
    remoteExec?.["remotes"],
    opencodeRemoteExec?.["remotes"],
    migrateBlock?.["remotes"],
    opencodeMigrate?.["remotes"],
  ]
  for (const candidate of candidates) {
    const normalized = normalizeMigrateRemotesValue(candidate)
    if (normalized !== undefined) return normalized
  }
  return []
}

async function buildMigrateDeps(deps: CliDeps, argsAfterMigrate: readonly string[]): Promise<MigrateCliDeps> {
  const { flags } = parseTransferArgs(argsAfterMigrate)
  const env = deps.env ?? process.env
  const agentDir =
    flagValue(flags, "agent-dir") ??
    deps.migrateAgentDir ??
    deps.daemonAgentDir ??
    deps.syncAgentDir ??
    agentDirFromHome(env, deps.homeDir)
  // Same effective-dir wiring as daemon serve: this builder is already
  // async, so it awaits the copy migration and falls back to legacy on
  // failure instead of deriving a possibly unmigrated new dir directly.
  let dataDir: string
  try {
    dataDir = (
      await resolveEffectivePortDataDir({
        agentDir,
        env,
        home: deps.homeDir,
        explicitDataDir: deps.migrateDataDir,
        log: (msg) => {
          try {
            console.error(msg)
          } catch {
            // console unavailable: the fallback dataDir still applies
          }
        },
      })
    ).dataDir
  } catch {
    dataDir = resolvePortDataDir({ explicit: deps.migrateDataDir, env, home: deps.homeDir, agentDir })
  }
  const storeRoot = join(dataDir, "dori")
  const journalDir = deps.migrateJournalDir ?? join(dataDir, "dori", "migrations")
  const safeGetLane = (laneKey: string) => {
    try {
      return getLane(storeRoot, laneKey)
    } catch {
      return undefined
    }
  }
  const durable = deps.migrateRemotes !== undefined ? {} : await loadDurableConfig({ cwd: agentDir }).catch(() => ({}))
  const remotes = deps.migrateRemotes ?? resolveMigrateRemotes(durable)
  const termPort =
    deps.termPort ??
    createTermGatewayPort({
      dataDir,
      ...(deps.termRunner !== undefined ? { runner: deps.termRunner } : {}),
      ...(deps.termWhichFn !== undefined ? { whichFn: deps.termWhichFn } : {}),
    })
  // Staging a terminal means starting an interactive shell: explicit dep wins,
  // otherwise default to the $SHELL basename ("sh" fallback via the helper).
  const ports = createRealMigratePorts({
    dataDir,
    remotes,
    env,
    termPort,
    ...(deps.migrateFetchFn !== undefined ? { fetchFn: deps.migrateFetchFn } : {}),
    terminalRunCommand:
      deps.migrateTerminalRunCommand !== undefined
        ? deps.migrateTerminalRunCommand
        : resolveDefaultTerminalRunCommand(env),
  })
  return {
    resolveLaneKind: (laneKey) => (safeGetLane(laneKey)?.sessionID !== undefined ? "opencode" : undefined),
    lanePort: ports.lanePort,
    inboxPort: ports.inboxPort,
    journalDir,
    dataDir,
  }
}

function buildTermCliDeps(deps: CliDeps): TermCliDeps {
  return {
    ...(deps.termPort !== undefined ? { port: deps.termPort } : {}),
    ...(deps.termRunner !== undefined ? { runner: deps.termRunner } : {}),
    ...(deps.termWhichFn !== undefined ? { whichFn: deps.termWhichFn } : {}),
    ...(deps.termAgentDir !== undefined ? { termAgentDir: deps.termAgentDir } : {}),
    ...(deps.termDataDir !== undefined ? { dataDir: deps.termDataDir } : {}),
    ...(deps.daemonAgentDir !== undefined ? { daemonAgentDir: deps.daemonAgentDir } : {}),
    ...(deps.syncAgentDir !== undefined ? { syncAgentDir: deps.syncAgentDir } : {}),
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
    ...(deps.env !== undefined ? { env: deps.env } : {}),
  }
}

function buildDutyCliDeps(deps: CliDeps): DutyCliDeps {
  return {
    ...(deps.dutyDataDir !== undefined ? { dataDir: deps.dutyDataDir } : {}),
    ...(deps.dutyDoriRoot !== undefined ? { doriRoot: deps.dutyDoriRoot } : {}),
    ...(deps.dutyAgentDir !== undefined ? { dutyAgentDir: deps.dutyAgentDir } : {}),
    ...(deps.dutyGhRunner !== undefined ? { ghRunner: deps.dutyGhRunner } : {}),
    ...(deps.daemonAgentDir !== undefined ? { daemonAgentDir: deps.daemonAgentDir } : {}),
    ...(deps.syncAgentDir !== undefined ? { syncAgentDir: deps.syncAgentDir } : {}),
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
    ...(deps.env !== undefined ? { env: deps.env } : {}),
  }
}

export function runCli(argv: string[], deps: CliDeps = {}): CliResult {
  const args = normalizeArgv(argv)
  const [command, ...rest] = args
  const isTTY = resolveIsTTY(deps)

  if (command === undefined) return { code: 1, lines: [...USAGE] }
  if (command === "--help" || command === "-h" || command === "help") return { code: 0, lines: [...USAGE] }

  if (command === "doctor") {
    const report = runDoctor(resolveDoctorDeps(deps))
    if (rest.includes("--json")) return { code: report.ok ? 0 : 1, lines: [JSON.stringify(report)] }
    return {
      code: report.ok ? 0 : 1,
      lines: [...report.checks.map((check) => `${check.id}: ${check.status} - ${check.detail}`), `ok: ${report.ok}`],
    }
  }

  if (command === "setup") {
    const dryRun = rest.includes("--dry-run")
    if (!dryRun && !isTTY) {
      return { code: 1, lines: [`${TTY_REFUSAL}: refusing to run setup without a TTY; re-run with --dry-run to preview the plan`] }
    }
    const plan = setupPlan(resolveSetupInput(deps))
    const planLines = [
      dryRun ? "setup plan (dry-run):" : "setup plan:",
      ...plan.stages.map((stage) => `${stage.id}: ${stage.skip ? "skip" : "run"} - ${stage.reason}`),
      ...plan.notes.map((note) => `note: ${note}`),
    ]
    if (dryRun) return { code: 0, lines: planLines }
    try {
      return { code: 0, lines: [...planLines, ...runSetupInstall(deps)] }
    } catch (error) {
      return { code: 1, lines: [...planLines, `setup install: refused; ${errorLine(error)}`] }
    }
  }

  if (command === "update") {
    const plan = updatePlan(deps.currentVersion ?? CURRENT_VERSION, deps.latestVersion ?? null)
    const lines = [plan.print]
    if (rest.includes("--apply")) {
      lines.push("print-only: upstream is the updater of record; --apply does not modify this installation")
      lines.push("cache note: clear stale cached plugin files after the upstream update completes, then restart the host")
    }
    return { code: 0, lines }
  }

  if (command === "account") {
    if (rest[0] !== undefined && rest[0] !== "status") return { code: 1, lines: [`unknown account subcommand: ${rest[0]}`, ...USAGE] }
    return { code: 0, lines: ["account: not signed in (signed-in: false)"] }
  }

  if (command === "sync") {
    if (hasSecretCliArg(rest)) return { code: 1, lines: [CLI_SECRET_REFUSAL] }
    const sub = rest[0]
    if (sub === "push" || sub === "pull") return runSyncTransfer(sub, rest.slice(1), deps, isTTY)
    if (sub === undefined || !(SYNC_SUBCOMMANDS as readonly string[]).includes(sub)) {
      return { code: 1, lines: [`unknown sync subcommand: ${sub ?? ""}`, ...USAGE] }
    }
    const ceremony = runSyncCeremony(sub as SyncSubcommand, rest.slice(1), {
      isTTY,
      syncStateDir: deps.syncStateDir,
      homeDir: deps.homeDir,
      readLine: deps.readLine,
    })
    if (sub === "status" && ceremony.code === 0) {
      const lastSync = readE2eeStatus(resolveSyncAgentDir(deps, new Map()))
      if (lastSync) {
        return {
          code: 0,
          lines: [
            ...ceremony.lines,
            `sync last-sync: ${lastSync.lastSyncAt} (${lastSync.direction}) path: ${lastSync.path} sha256: ${lastSync.sha256.slice(0, 16)}`,
          ],
        }
      }
    }
    return ceremony
  }

  if (command === "daemon") {
    if (hasSecretCliArg(rest)) return { code: 1, lines: [CLI_SECRET_REFUSAL] }
    const sub = rest[0]
    if (sub === undefined || !(DAEMON_SUBCOMMANDS as readonly string[]).includes(sub)) {
      return { code: 1, lines: [`unknown daemon subcommand: ${sub ?? ""}`, ...USAGE] }
    }
    const argsAfterSub = rest.slice(1)
    if (sub === "serve") return runDaemonServe(argsAfterSub, deps)
    if (sub === "devices") return runDaemonDevices(deps, parseTransferArgs(argsAfterSub).flags)
    if (sub === "status") return runDaemonStatus(deps, parseTransferArgs(argsAfterSub).flags)
    if (sub === "pair") return runDaemonPair(argsAfterSub, deps, isTTY)
    return runDaemonWake(argsAfterSub, deps, isTTY)
  }

  if (command === "mesh") {
    return runMeshCli(rest, {
      isTTY,
      ...(deps.meshAgentDir !== undefined ? { meshAgentDir: deps.meshAgentDir } : {}),
      ...(deps.daemonAgentDir !== undefined ? { daemonAgentDir: deps.daemonAgentDir } : {}),
      ...(deps.syncAgentDir !== undefined ? { syncAgentDir: deps.syncAgentDir } : {}),
      ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
      ...(deps.env !== undefined ? { env: deps.env } : {}),
      ...(deps.meshReadSecretLine !== undefined ? { readSecretLine: deps.meshReadSecretLine } : {}),
    })
  }

  if (command === "term") {
    // The term-gateway port methods are async, so the real CLI entry
    // awaits runTermCli in the main guard below (like migrate). This sync
    // dispatch never fakes a run. No secret pre-read is needed for these
    // verbs; send text is operator terminal text by design.
    return {
      code: TERM_USAGE_EXIT,
      lines: ["term: async CLI entry required; run omo-port term list|run|read|send|wait|kill|remove ... from the terminal entrypoint", ...TERM_USAGE],
    }
  }

  if (command === "duty" || command === "backlog" || command === "loop") {
    return runDutyCli([command, ...rest], buildDutyCliDeps(deps))
  }

  if (command === "migrate") {
    // migrate_run is async (lane-port probes and journaling); the real CLI
    // entry awaits runMigrateCli in the main guard below. This sync dispatch
    // never fakes a run.
    return {
      code: MIGRATE_EXIT.usage,
      lines: ["migrate: async CLI entry required; run omo-port migrate [--dry-run] --lane <key> --to <kind> from the terminal entrypoint", ...MIGRATE_USAGE],
    }
  }

  if ((DORI_EXT_COMMANDS as readonly string[]).includes(command)) {
    // Wave 6 extensions are async (the host runner may answer
    // asynchronously); the real CLI entry awaits runDoriExtCli in the main
    // guard below, like migrate. This sync dispatch never fakes a run.
    return {
      code: 64,
      lines: [`${command}: async CLI entry required; run omo-port ${command} ... from the terminal entrypoint`, ...DORI_EXT_USAGE],
    }
  }

  if (command === "thread") {
    if (rest[0] !== "list") return { code: 1, lines: [`unknown thread subcommand: ${rest[0] ?? ""}`, ...USAGE] }
    return { code: 0, lines: ["upstream sessions via opencode session list"] }
  }

  return { code: 1, lines: [`unknown command: ${command}`, ...USAGE] }
}

if (import.meta.main) {
  void (async () => {
    const argv = process.argv.slice(2)
    const isTTY = process.stdin.isTTY ?? false
    const normalized = normalizeArgv(argv)
    if (normalized[0] === "daemon" && normalized[1] === "serve") {
      const outcome = await runDaemonServeCli({ isTTY }, normalized.slice(2))
      for (const line of outcome.lines) console.log(line)
      if (outcome.code !== 0) process.exit(outcome.code)
      await new Promise<void>((resolvePromise) => {
        process.once("SIGINT", () => resolvePromise())
        process.once("SIGTERM", () => resolvePromise())
      })
      try {
        await outcome.close?.()
      } catch {
        // Shutdown is best effort; the process is exiting either way.
      }
      process.exit(0)
    }
    if (normalized[0] === "migrate") {
      const outcome = await runMigrateCli(normalized.slice(1), await buildMigrateDeps({}, normalized.slice(1)))
      for (const line of outcome.lines) console.log(line)
      process.exit(outcome.code)
    }
    if (normalized[0] === "term") {
      const outcome = await runTermCli(normalized.slice(1), buildTermCliDeps({ env: process.env }))
      for (const line of outcome.lines) console.log(line)
      process.exit(outcome.code)
    }
    if (normalized[0] === "hermes") {
      const durable = await loadDurableConfig({ cwd: process.cwd() }).catch(() => ({} as Record<string, unknown>))
      const record = durable as Record<string, unknown>
      const opencodeBlock = record["opencode"]
      const hermesBlock =
        record["hermes"] ??
        (opencodeBlock !== null && typeof opencodeBlock === "object" && !Array.isArray(opencodeBlock)
          ? (opencodeBlock as Record<string, unknown>)["hermes"]
          : undefined)
      const hermesArgs = normalized.slice(1)
      const hermesDataDir = resolvePortDataDir({ env: process.env })
      // One mount for all 71 Hermes CLI verbs (W10): config/profile/secrets/
      // approvals delegate to the W1 substrate CLI and login/logout/auth/
      // model/fallback to the W2 auth CLI inside hermes-commands.ts.
      const outcome = await runHermesCommandsCli(
        {
          dataDir: hermesDataDir,
          env: process.env,
          config: hermesBlock,
          transport: createFetchTransport({}),
          prompter: createTtyPrompter({ input: process.stdin, output: process.stderr, isTTY }),
          tokenStore: createHermesTokenStore(hermesDataDir),
          browser: createBrowserOpener(),
          services: {},
          applyConfig: (block) => {
            const configPath = join(resolveOpencodeRoots(process.env).config, "opencode.json")
            writeOpencodeConfigFile(configPath, (text) =>
              mergeOpencodeBlockIntoText(text, { hermes: block }, { prefer: "incoming" }),
            )
          },
        },
        hermesArgs,
      )
      for (const line of outcome.lines) console.log(line)
      process.exit(outcome.code)
    }
    if ((DORI_EXT_COMMANDS as readonly string[]).includes(normalized[0] ?? "")) {
      // No default hostRunner: host install/update/service actions stay
      // plan-only until a runner is injected by a caller that owns one.
      const outcome = await runDoriExtCli(normalized, {
        dataDir: resolvePortDataDir({ env: process.env }),
        env: process.env,
        isTTY,
      })
      for (const line of outcome.lines) console.log(line)
      process.exit(outcome.code)
    }
    const meshSub = normalized[1]
    const wantsMeshSecret =
      isTTY && normalized[0] === "mesh" && meshSub === "join" && !hasMeshSecretCliArg(normalized.slice(1))
    let meshSecretLine: string | undefined
    if (wantsMeshSecret) {
      // Pre-read the one secret line here (async readline) and inject it as
      // the synchronous reader runMeshCli expects; it never enters argv.
      const rl = createInterface({ input: process.stdin, output: process.stderr })
      try {
        meshSecretLine = await rl.question(MESH_JOIN_PROMPT)
      } catch {
        // Stdin closed before a line arrived; mesh refuses with an empty-secret refusal.
        meshSecretLine = undefined
      } finally {
        rl.close()
      }
    }
    const preReadSecret = meshSecretLine
    const sub = normalized[1]
    const wantsPhrasePrompt =
      isTTY &&
      normalized[0] === "sync" &&
      sub !== undefined &&
      (PHRASE_PROMPT_SUBCOMMANDS as readonly string[]).includes(sub) &&
      !hasSecretCliArg(normalized.slice(1))
    if (wantsPhrasePrompt) {
      const rl = createInterface({ input: process.stdin, output: process.stderr })
      try {
        // The answer is discarded: the local ceremony does not need phrase content.
        await rl.question(SYNC_PHRASE_PROMPT)
      } catch {
        // Stdin closed before a line arrived; the ceremony does not need phrase content.
      } finally {
        rl.close()
      }
    }
    const result = runCli(argv, {
      isTTY,
      ...(preReadSecret !== undefined ? { meshReadSecretLine: () => preReadSecret } : {}),
    })
    for (const line of result.lines) console.log(line)
    process.exit(result.code)
  })()
}
