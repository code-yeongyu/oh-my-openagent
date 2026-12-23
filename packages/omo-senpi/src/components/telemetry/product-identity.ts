import { createHash, randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { omoHomeDir, userHomeDir } from "@oh-my-opencode/utils/home-directory"
import { fileURLToPath } from "node:url"
import { dirname, join, sep } from "node:path"
import {
  DEFAULT_POSTHOG_HOST,
  type TelemetryEnv,
  type TelemetryProductConfig,
} from "@oh-my-opencode/telemetry-core/injected"
import { AGENT_DIR_ENV_NAMES, resolveAgentHome } from "../agent-home/resolve-agent-home"
import { type BundledSkillsOverrideLogger, resolveBundledSkillsOverride } from "../bundled-skills/override"
import { ALL_KNOWN_MODEL_IDS, KNOWN_MODELS, KNOWN_PROVIDERS, type KnownProvider } from "./model-vocabulary"

export const OMO_NATIVE_POSTHOG_API_KEY = "phc_r6UYQzNZcGYSzKw4PxCiVrZepGqV3dw9qcvcKtRNUWAn"

// Schema version shared by every native client. One constant, because two hardcoded literals in two
// clients half-apply a bump: a session row and a task row would disagree about their own schema.
// v3: every event additionally carries the shared attribution properties `surface` (cli | desktop)
// and `install_id` (random per-installation id shared by CLI and Desktop through the agent home).
// v4: `distinct_id` is `install_hash` = sha256(install id), the raw `install_id` property is gone,
// and `ci` marks CI runs.
// v5 (#15976): the collector is the only PostHog writer; the wire carries the client's PostHog property names,
// provider and account lists, utc_offset_minutes and the wave-size buckets, and the relay sends v5 records under
// the client's own event names.
export const OMO_NATIVE_SCHEMA_VERSION = 5

export { ALL_KNOWN_MODEL_IDS, KNOWN_MODELS, KNOWN_PROVIDERS } from "./model-vocabulary"
export type { KnownProvider } from "./model-vocabulary"

export type { OmoNativeEventName, OmoNativePropertySchema, OmoNativePropertyType } from "./event-schemas"
export {
  BUILTIN_CATEGORY_NAMES,
  BUILTIN_SKILL_NAMES,
  COMPUTER_USE_ACTIVATION_SOURCES,
  COMPUTER_USE_BACKENDS,
  COMPUTER_USE_ENGINE_ERROR_CODES,
  COMPUTER_USE_PERMISSIONS,
  COMPUTER_USE_PERMISSION_SCOPES,
  COMPUTER_USE_PLATFORMS,
  CURATED_AGENTS,
  OMO_NATIVE_COMMON_PROPERTY_SCHEMAS,
  OMO_NATIVE_EVENT_SCHEMAS,
  OMO_NATIVE_PROPERTY_ALLOWLISTS,
} from "./event-schemas"

declare const OMO_SENPI_PACKAGE_VERSION: string

export const OMO_SENPI_VERSION =
  typeof OMO_SENPI_PACKAGE_VERSION === "string" ? OMO_SENPI_PACKAGE_VERSION : readPackageVersion()
const SALT_FILE_NAME = "session-id-salt"
const SALT_LENGTH = 32
const fallbackSalts = new Map<string, Buffer>()

export function createOmoNativeProductConfig(): TelemetryProductConfig {
  return {
    cacheDirName: "omo-native",
    defaultApiKey: OMO_NATIVE_POSTHOG_API_KEY,
    defaultHost: DEFAULT_POSTHOG_HOST,
    eventName: "daily_active",
    packageName: "@oh-my-opencode/omo-senpi",
    packageVersion: OMO_SENPI_VERSION,
    platform: "omo-senpi",
    productEnvPrefix: "OMO_SENPI",
    productName: "omo-native",
  }
}

export function getOmoNativeStateDir(env: TelemetryEnv = process.env): string {
  return join(resolveAgentHome({ env }), "omo-senpi", "omo-native")
}

/**
 * The bundled skills directory, ending in a path separator (callers append `<skill>/SKILL.md`). A valid
 * OMO_BUNDLED_SKILLS_DIR wins through the bundled-skills loader's own resolver, so both name the same tree; an
 * invalid value is reported once per process by that resolver and falls back to the plugin's skills.
 */
export function getBuiltinSkillsRoot(
  env: Record<string, string | undefined> = process.env,
  logger?: BundledSkillsOverrideLogger,
): string {
  const override = resolveBundledSkillsOverride(env, logger)
  if (override !== undefined) return override.endsWith(sep) || override.endsWith("/") ? override : `${override}${sep}`
  // Source entrypoints and generated plugin bundles have different directory depths.
  return fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "../../../skills/" : "../skills/", import.meta.url))
}

/** The salt lives under the agent home resolved from `env`, the same env the caller resolves its other state from (#11638). */
export function hashSessionId(rawId: string, env: TelemetryEnv = process.env): string {
  const salt = readOrCreateSalt(join(getOmoNativeStateDir(env), SALT_FILE_NAME))
  return createHash("sha256").update(salt).update(rawId).digest("hex")
}

/**
 * Mask a provider/model pair for export.
 *
 * The two halves carry different privacy weight, so they are masked by different rules:
 * - `provider` is user-authored configuration. Anything outside `KNOWN_PROVIDERS` becomes `custom`,
 *   because a self-hosted gateway name can identify a company or a person.
 * - `model_id` is a public product name. It survives whenever it matches the shipped vocabulary
 *   exactly, no matter which provider routed it, so a known model reached through OpenRouter,
 *   LiteLLM, or a private gateway stays readable instead of collapsing to `custom`.
 *
 * A model id outside the vocabulary - a fine-tune, an internal codename - is always `custom`.
 * This is the contract published in `docs/reference/senpi-telemetry.md`.
 */

const INSTALL_ID_FILE_NAME = "install-id"
const INSTALL_ID_PATTERN = /^[0-9a-f]{64}$/
const fallbackInstallIds = new Map<string, string>()

/** Where the event came from: the standalone CLI, or a runtime embedded in OmO Desktop. */
export type OmoNativeSurface = "cli" | "desktop"

export type OmoNativeAttributionInput = {
  readonly env?: TelemetryEnv
  /** Injected by tests; defaults to the runtime's resolved agent home. */
  readonly stateDir?: string
}

/**
 * Shared attribution for every omo-native event. The install id is a random 64-hex id stored next to
 * the session-id salt, so the CLI and the Desktop-bundled runtime on one machine converge on one id
 * without deriving anything from the machine itself. A valid `OMO_NATIVE_INSTALL_ID` env override
 * wins, because a Desktop host pins a remote (SSH/WSL) runtime to ITS local installation id.
 * `OMO_NATIVE_SURFACE=desktop` is set by the Desktop host; anything else is the CLI. `ci` marks a
 * process running under a CI runner (`CI` set to anything but empty, `0` or `false`), so automated
 * traffic can be separated from people at query time.
 */
export function getOmoNativeAttribution(input: OmoNativeAttributionInput = {}): {
  readonly surface: OmoNativeSurface
  readonly install_hash: string
  readonly ci: boolean
} {
  const env = input.env ?? process.env
  const surface: OmoNativeSurface = env["OMO_NATIVE_SURFACE"]?.trim() === "desktop" ? "desktop" : "cli"
  const envInstallId = env["OMO_NATIVE_INSTALL_ID"]?.trim() ?? ""
  const installId = INSTALL_ID_PATTERN.test(envInstallId)
    ? envInstallId
    : input.stateDir !== undefined
      ? readOrCreateInstallId(join(input.stateDir, INSTALL_ID_FILE_NAME))
      : resolveUserInstallId(env)
  return {
    surface,
    install_hash: createHash("sha256").update(installId).digest("hex"),
    ci: isCiEnv(env["CI"]),
  }
}

function isCiEnv(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase() ?? ""
  return normalized !== "" && normalized !== "0" && normalized !== "false"
}

/** Attach the shared attribution to a product config; the fixed identity keys still win downstream. */
export function withOmoNativeAttribution(
  product: TelemetryProductConfig,
  input: OmoNativeAttributionInput = {},
): TelemetryProductConfig {
  return {
    ...product,
    additionalProperties: { ...product.additionalProperties, ...getOmoNativeAttribution(input) },
  }
}

export function maskProviderAndModel(provider: string, modelId: string): { provider: string; model_id: string } {
  return {
    provider: isKnownProvider(provider) ? provider : "custom",
    model_id: ALL_KNOWN_MODEL_IDS.has(modelId) ? modelId : "custom",
  }
}

function isKnownProvider(provider: string): provider is KnownProvider {
  return Object.hasOwn(KNOWN_MODELS, provider)
}

function readOrCreateSalt(path: string): Buffer {
  const persisted = readSalt(path)
  if (persisted !== undefined) return persisted

  const salt = randomBytes(SALT_LENGTH)
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, salt, { flag: "wx", mode: 0o600 })
    fallbackSalts.delete(path)
    return salt
  } catch {
    const concurrentlyCreated = readSalt(path)
    if (concurrentlyCreated !== undefined) return concurrentlyCreated
    try {
      writeFileSync(path, salt, { flag: "w", mode: 0o600 })
      fallbackSalts.delete(path)
      return salt
    } catch {
      const fallback = fallbackSalts.get(path)
      if (fallback !== undefined) return fallback
      fallbackSalts.set(path, salt)
      return salt
    }
  }
}

/**
 * One anonymous id per user, whatever agent home a process resolves (#10934). The id lives at the path OmO Desktop
 * uses, `<user home>/.omo/agent/omo-senpi/omo-native/install-id`, so an agent-dir override (an orchestrator's
 * isolated agent dir per run) or a pre-unification flat `~/.omo` layout no longer mints a new person. An id an older
 * release wrote under the resolved agent home is adopted once into that path, so an existing install keeps its id.
 */
export function getOmoNativeInstallIdPath(env: TelemetryEnv = process.env): string {
  return join(omoHomeDir(env, userHome(env)), "agent", "omo-senpi", "omo-native", INSTALL_ID_FILE_NAME)
}

function resolveUserInstallId(env: TelemetryEnv): string {
  const canonical = getOmoNativeInstallIdPath(env)
  // The legacy id is the one the user's own install wrote, so an orchestrator's agent-dir override is ignored here:
  // otherwise its first post-upgrade run would mint the permanent id instead of adopting the real one.
  const legacy = join(
    resolveAgentHome({ env: withoutAgentDirOverrides(env), homeDir: userHome(env) }),
    "omo-senpi",
    "omo-native",
    INSTALL_ID_FILE_NAME,
  )
  if (legacy === canonical) return readOrCreateInstallId(canonical)
  const shared = readInstallId(canonical)
  if (shared !== undefined) return shared
  const adopted = readInstallId(legacy)
  if (adopted === undefined) return readOrCreateInstallId(canonical)
  try {
    mkdirSync(dirname(canonical), { recursive: true })
    writeFileSync(canonical, `${adopted}\n`, { flag: "wx", mode: 0o600 })
  } catch {
    // A concurrent writer (the Desktop, or another CLI process) may have created it first; its id wins below.
  }
  return readInstallId(canonical) ?? adopted
}

function withoutAgentDirOverrides(env: TelemetryEnv): TelemetryEnv {
  const names: readonly string[] = AGENT_DIR_ENV_NAMES
  return Object.fromEntries(Object.entries(env).filter(([name]) => !names.includes(name)))
}

function userHome(env: TelemetryEnv): string {
  const fromEnv = (process.platform === "win32" ? env["USERPROFILE"] : env["HOME"])?.trim()
  return fromEnv ? fromEnv : userHomeDir()
}

function readOrCreateInstallId(path: string): string {
  const persisted = readInstallId(path)
  if (persisted !== undefined) return persisted

  const installId = randomBytes(SALT_LENGTH).toString("hex")
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${installId}\n`, { flag: "wx", mode: 0o600 })
    fallbackInstallIds.delete(path)
    return installId
  } catch {
    const concurrentlyCreated = readInstallId(path)
    if (concurrentlyCreated !== undefined) return concurrentlyCreated
    try {
      writeFileSync(path, `${installId}\n`, { flag: "w", mode: 0o600 })
      fallbackInstallIds.delete(path)
      return installId
    } catch {
      const fallback = fallbackInstallIds.get(path)
      if (fallback !== undefined) return fallback
      fallbackInstallIds.set(path, installId)
      return installId
    }
  }
}

function readInstallId(path: string): string | undefined {
  try {
    const value = readFileSync(path, "utf8").trim()
    return INSTALL_ID_PATTERN.test(value) ? value : undefined
  } catch {
    // Missing or malformed id is repaired by the caller. Telemetry identity must never block the host.
    return undefined
  }
}

function readSalt(path: string): Buffer | undefined {
  try {
    const salt = readFileSync(path)
    return salt.length === SALT_LENGTH ? salt : undefined
  } catch {
    // Missing or unreadable salt is repaired by the caller. Telemetry identity must never block the host.
    return undefined
  }
}

function readPackageVersion(): string {
  try {
    const parsed: unknown = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"))
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const version = Reflect.get(parsed, "version")
      if (typeof version === "string") return version
    }
  } catch {
    return "0.0.0"
  }
  return "0.0.0"
}
