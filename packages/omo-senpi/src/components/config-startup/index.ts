import { existsSync } from "node:fs"
import { posix, win32 } from "node:path"
import { omoHomeDir } from "@oh-my-opencode/utils/home-directory"

import {
  runMigrations,
  type MigrationBoundary,
  type MigrationClock,
  type MigrationEnvironment,
  type MigrationFileSystem,
  type MigrationRunResult,
} from "@oh-my-opencode/omo-config-core"
import {
  createLegacyConfigMigrationPlans,
  type ConfigMigrationDiscoveryFileSystem,
  type ConfigMigrationPathOperations,
  type CreateLegacyConfigMigrationPlansOptions,
} from "@oh-my-opencode/omo-opencode/config-migration"
import { DEVIN_SWE2_SERVED_LANES, isUnservedDevinSWE2Selector } from "@oh-my-opencode/model-core"
import { categoryShadowedAgentNames, categoryShadowMessage } from "@oh-my-opencode/senpi-task/category-shadow"
import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import { loadSenpiOmoConfig, type SenpiOmoConfigResult } from "../config-resolution"
import { isMetadataOnlyLaunch } from "./metadata-launch"
import { loadOnboardingScanRuntime } from "../onboarding/scan-runtime-loader"
import { mayReportOpenCodeRouting } from "./opencode-routing-gate"
import type { createOpenCodeRoutingNoticePlan } from "./opencode-routing-notice"

export type SenpiStartupMigrationOptions = {
  readonly backupTimestamp?: string
  readonly clock?: MigrationClock
  /** The OpenCode routing notice, loaded by the caller; without it the migration runs without that plan. */
  readonly createRoutingNoticePlan?: typeof createOpenCodeRoutingNoticePlan
  readonly cwd: string
  readonly discoveryFileSystem?: ConfigMigrationDiscoveryFileSystem
  readonly env?: MigrationEnvironment
  readonly environment?: Readonly<Record<string, string | undefined>>
  readonly fileSystem?: MigrationFileSystem
  readonly homeDir?: string
  readonly isProcessAlive?: (pid: number) => boolean
  readonly onBoundary?: (boundary: MigrationBoundary) => void
  readonly pathOperations?: ConfigMigrationPathOperations
  readonly pid?: number
  readonly platform?: NodeJS.Platform
}

export type SenpiStartupMigrationResult = {
  readonly error?: string
  readonly journalResumed: boolean
  // A live peer host (e.g. a warmed spare starting beside the primary) holds the migration lock and
  // is migrating this same home, so this host has nothing to report (#12115). Never a warning.
  readonly peerMigrating?: true
  readonly migratedFrom: readonly string[]
  readonly results: readonly MigrationRunResult[]
}

export interface ConfigStartupComponentOptions {
  readonly argv?: readonly string[]
  readonly environment?: Readonly<Record<string, string | undefined>>
  readonly loadConfig?: typeof loadSenpiOmoConfig
  readonly loadRoutingNoticePlan?: LoadRoutingNoticePlan
  readonly resolveCwd?: () => string
  readonly runMigration?: (options: SenpiStartupMigrationOptions) => SenpiStartupMigrationResult
}

type NotificationUi = {
  notify(message: string, type?: "info" | "warning" | "error"): void
}

function homeDirectory(options: SenpiStartupMigrationOptions): string {
  const environment = options.environment ?? process.env
  return options.homeDir ?? environment["HOME"] ?? environment["USERPROFILE"] ?? ""
}

function migratedSources(results: readonly MigrationRunResult[]): readonly string[] {
  return [
    ...new Set(
      results.flatMap((result) =>
        result.status === "migrated" ? (result.preview?.backupMoves.map((move) => move.from) ?? []) : [],
      ),
    ),
  ].sort()
}

function legacyPlanOptions(
  options: SenpiStartupMigrationOptions,
  homeDir: string,
): CreateLegacyConfigMigrationPlansOptions {
  return {
    ...(options.backupTimestamp === undefined ? {} : { backupTimestamp: options.backupTimestamp }),
    cwd: options.cwd,
    ...(options.discoveryFileSystem === undefined ? {} : { fileSystem: options.discoveryFileSystem }),
    environment: options.environment ?? process.env,
    homeDir,
    pathOperations: options.pathOperations ?? (options.platform === "win32" ? win32 : posix),
    ...(options.platform === undefined ? {} : { platform: options.platform }),
  }
}

/** Runs the shared, lock-protected migration engine before Senpi reads its unified configuration. */
export function runSenpiStartupMigration(options: SenpiStartupMigrationOptions): SenpiStartupMigrationResult {
  const homeDir = homeDirectory(options)
  if (homeDir.length === 0) {
    return {
      error: "Cannot migrate configuration because no home directory is available",
      journalResumed: false,
      migratedFrom: [],
      results: [],
    }
  }

  const pathOperations = options.pathOperations ?? (options.platform === "win32" ? win32 : posix)
  const environment = options.environment ?? process.env
  try {
    const batch = runMigrations({
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
      ...(options.isProcessAlive === undefined ? {} : { isProcessAlive: options.isProcessAlive }),
      ...(options.onBoundary === undefined ? {} : { onBoundary: options.onBoundary }),
      ...(options.pid === undefined ? {} : { pid: options.pid }),
      discover: () => [
        ...createLegacyConfigMigrationPlans(legacyPlanOptions(options, homeDir)),
        // Native-only: what it reports is what the native harness ignores.
        ...(options.createRoutingNoticePlan === undefined
          ? []
          : [
              options.createRoutingNoticePlan({
                environment,
                homeDir,
                targetPath: userConfigPath(homeDir, pathOperations, options.fileSystem),
              }),
            ]),
      ],
    })
    return {
      ...(batch.status === "locked" ? { peerMigrating: true as const } : {}),
      journalResumed: batch.journalResumed,
      migratedFrom: migratedSources(batch.results),
      results: batch.results,
    }
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : String(error),
      journalResumed: false,
      migratedFrom: [],
      results: [],
    }
  }
}

// The file omo-config-core's loader reads as the user layer: omo.jsonc, else omo.json; the
// unification plan creates omo.jsonc.
function userConfigPath(
  homeDir: string,
  pathOperations: ConfigMigrationPathOperations,
  fileSystem: MigrationFileSystem | undefined,
): string {
  const exists = fileSystem?.existsSync ?? existsSync
  const jsonc = pathOperations.join(omoHomeDir(process.env, homeDir, pathOperations), "omo.jsonc")
  const json = pathOperations.join(omoHomeDir(process.env, homeDir, pathOperations), "omo.json")
  return exists(jsonc) || !exists(json) ? jsonc : json
}

type LoadRoutingNoticePlan = () => Promise<typeof createOpenCodeRoutingNoticePlan>

async function routingNoticePlan(
  load: LoadRoutingNoticePlan,
  environment: Readonly<Record<string, string | undefined>>,
  ctx: ComponentContext,
): Promise<typeof createOpenCodeRoutingNoticePlan | undefined> {
  const homeDir = homeDirectory({ cwd: "", environment })
  if (homeDir.length === 0) return undefined
  try {
    const targetPath = userConfigPath(homeDir, process.platform === "win32" ? win32 : posix, undefined)
    return mayReportOpenCodeRouting({ environment, homeDir, targetPath }) ? await load() : undefined
  } catch (error) {
    // The notice is advice: a start must not fail on it, and the next start tries again.
    ctx.logger.warn("OmO Native: the OpenCode routing notice could not be prepared", { error: String(error) })
    return undefined
  }
}

export function createConfigStartupComponent(options: ConfigStartupComponentOptions = {}): OmoSenpiComponent {
  const loadConfig = options.loadConfig ?? loadSenpiOmoConfig
  const resolveCwd = options.resolveCwd ?? (() => process.cwd())
  const runMigration = options.runMigration ?? runSenpiStartupMigration
  const argv = options.argv ?? process.argv.slice(2)
  const loadRoutingNoticePlan =
    options.loadRoutingNoticePlan ?? (async () => (await loadOnboardingScanRuntime()).createOpenCodeRoutingNoticePlan)
  return {
    name: "config-startup",
    async register(pi: SenpiExtensionAPI, ctx: ComponentContext): Promise<void> {
      if (isMetadataOnlyLaunch(argv)) return
      const cwd = resolveCwd()
      const createRoutingNoticePlan = await routingNoticePlan(
        loadRoutingNoticePlan,
        options.environment ?? process.env,
        ctx,
      )
      const migration = runMigration({
        cwd,
        ...(createRoutingNoticePlan === undefined ? {} : { createRoutingNoticePlan }),
      })
      if (migration.peerMigrating === true)
        ctx.logger.debug?.("OmO Native: configuration migration skipped; another host holds the migration lock")
      const config = loadConfig({ cwd })
      const notices = notificationMessages(migration, config)
      let reported = false
      pi.on("session_start", (_payload, eventCtx) => {
        if (reported || notices.length === 0) return
        reported = true
        for (const notice of notices) notifyOrLog(eventCtx, ctx, notice.message, notice.type)
      })
    },
  }
}

export type StartupNotice = {
  readonly message: string
  readonly type: "info" | "warning"
}

const NOT_IMPORTED_PREFIX = "not imported: "

export function notificationMessages(
  migration: SenpiStartupMigrationResult,
  config: SenpiOmoConfigResult,
): readonly StartupNotice[] {
  const messages: StartupNotice[] = []
  if (migration.error !== undefined)
    messages.push({ message: `OmO Native: configuration migration: ${migration.error}`, type: "warning" })
  else if (migration.migratedFrom.length > 0)
    messages.push({
      message: `OmO Native: migrated legacy configuration from ${migration.migratedFrom.join(", ")}`,
      type: "info",
    })
  else if (migration.journalResumed)
    messages.push({ message: "OmO Native: recovered an interrupted configuration migration", type: "info" })
  // A key both the user and the project legacy config carry is dropped by each transform; name it once.
  const migrationDiagnostics = migration.results
    .flatMap((result) => result.diagnostics)
    .filter(
      (diagnostic, index, all) => !diagnostic.startsWith(NOT_IMPORTED_PREFIX) || all.indexOf(diagnostic) === index,
    )
  if (migrationDiagnostics.length > 0) {
    // The keys the transform dropped still live in the migrated sources' backups; name that place
    // once so a dropped setting has an address to recover from (#10974).
    const droppedKeys = migrationDiagnostics.some((diagnostic) => diagnostic.startsWith(NOT_IMPORTED_PREFIX))
    const backups = droppedKeys
      ? [
          ...new Set(
            migration.results.flatMap((result) =>
              result.status === "migrated" ? (result.preview?.backupMoves.map((move) => move.to) ?? []) : [],
            ),
          ),
        ].sort()
      : []
    const backupSuffix = backups.length > 0 ? `; backup: ${backups.join(", ")}` : ""
    messages.push({
      message: `OmO Native: configuration migration: ${migrationDiagnostics.join("; ")}${backupSuffix}`,
      type: "warning",
    })
  }
  if (config.diagnostics.length > 0)
    messages.push({
      message: `OmO Native: configuration diagnostics: ${config.diagnostics.map((diagnostic) => diagnostic.message).join("; ")}`,
      type: "warning",
    })
  const shadowed = categoryShadowedAgentNames(config.config)
  if (shadowed.length > 0)
    messages.push({
      message: `OmO Native: ${shadowed.map((name) => categoryShadowMessage(config.config, name)).join("; ")}`,
      type: "warning",
    })
  const unserved = unservedDevinSelectors(config.config)
  if (unserved.length > 0)
    messages.push({
      message: `OmO Native: Devin does not serve ${unserved.map((entry) => `${entry.selector} (${entry.path})`).join(", ")}; SWE-2 runs as ${servedDevinLanes()}`,
      type: "warning",
    })
  return messages
}

type ConfiguredSelector = { readonly selector: string; readonly path: string }

// A category or agent pinned to a Devin SWE-2 id Cascade does not serve resolves like any other
// model and then fails every request with permission_denied; say so once at startup instead.
function unservedDevinSelectors(config: SenpiOmoConfigResult["config"]): readonly ConfiguredSelector[] {
  const selectors: ConfiguredSelector[] = []
  for (const [section, entries] of [
    ["categories", config.categories],
    ["agents", config.agents],
  ] as const) {
    for (const [name, entry] of Object.entries(entries ?? {})) {
      if (entry === undefined) continue
      const base = `${section}.${name}`
      if (entry.model !== undefined) selectors.push({ selector: entry.model, path: `${base}.model` })
      selectors.push(...listSelectors(entry.models, `${base}.models`))
      if ("fallback_models" in entry) selectors.push(...listSelectors(entry.fallback_models, `${base}.fallback_models`))
    }
  }
  return selectors.filter((entry) => isUnservedDevinSWE2Selector(entry.selector))
}

function listSelectors(value: unknown, path: string): readonly ConfiguredSelector[] {
  if (typeof value === "string") return [{ selector: value, path }]
  if (!Array.isArray(value)) return []
  return value.flatMap((item: unknown, index): readonly ConfiguredSelector[] => {
    const selector =
      typeof item === "string"
        ? item
        : typeof item === "object" && item !== null
          ? Reflect.get(item, "model")
          : undefined
    return typeof selector === "string" ? [{ selector, path: `${path}[${index}]` }] : []
  })
}

function servedDevinLanes(): string {
  const lanes = DEVIN_SWE2_SERVED_LANES.map((lane) => `devin/${lane}`)
  return `${lanes.slice(0, -1).join(", ")} or ${lanes.at(-1)}`
}

function notificationUi(value: unknown): NotificationUi | undefined {
  if (typeof value !== "object" || value === null || !("ui" in value)) return undefined
  return isNotificationUi(value.ui) ? value.ui : undefined
}

function isNotificationUi(value: unknown): value is NotificationUi {
  return typeof value === "object" && value !== null && typeof Reflect.get(value, "notify") === "function"
}

function notifyOrLog(eventCtx: unknown, ctx: ComponentContext, message: string, type: "info" | "warning"): void {
  const ui = notificationUi(eventCtx)
  if (ui !== undefined) {
    ui.notify(message, type)
    return
  }
  if (type === "warning") ctx.logger.warn(message)
  else ctx.logger.info(message)
}
