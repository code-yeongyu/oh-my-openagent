import { randomBytes } from "node:crypto"
import { arch, platform } from "node:os"
import { join } from "node:path"
import type { WireAttributes } from "./otlp-config"
import { createOtlpTelemetryTransport } from "./otlp-transport-start"
import { type IngestKeyProduct, invalidateInstallIngestKey, resolveInstallIngestKey } from "./otlp-ingest-key"
import { KNOWN_TERMINAL_PROGRAMS } from "./terminal-program"
import type { OtlpTelemetryTransport } from "./otlp-transport-types"
import type { TelemetryCaptureMessage, TelemetryDiagnosticInput, TelemetryEnv, TelemetryTransport } from "./types"

/**
 * The OSS editions' daily-active ping through the omo-telemetry collector (oh-my-openagent#15976 step D): the
 * collector is the only PostHog writer, and it relays these rows to the editions' own project. The wire carries only
 * the fields the privacy review kept: the time zone as a UTC offset, the locale as a 2-letter language, shell and
 * terminal as named values; no CPU model, CPU count or memory size, and no person properties.
 */
export type DailyActiveCollectorSpec = {
  readonly product: Exclude<IngestKeyProduct, "omo-senpi">
  /** The PostHog event the edition sends (`omo_daily_active`, `omo_codex_daily_active`). */
  readonly event: string
  readonly productEnvPrefix: string
  /** The directory that holds the spool and the ingest-key cache (`<root>/<product>/...`). */
  readonly root: string
  readonly env: TelemetryEnv
  readonly consent?: () => boolean
  readonly diagnostics?: (input: TelemetryDiagnosticInput) => void
}

const DAILY_ACTIVE_LANGUAGES = [
  "ar",
  "bg",
  "bn",
  "ca",
  "cs",
  "da",
  "de",
  "el",
  "en",
  "es",
  "et",
  "fa",
  "fi",
  "fr",
  "he",
  "hi",
  "hr",
  "hu",
  "id",
  "it",
  "ja",
  "ko",
  "lt",
  "lv",
  "ms",
  "nb",
  "nl",
  "no",
  "pl",
  "pt",
  "ro",
  "ru",
  "sk",
  "sl",
  "sr",
  "sv",
  "th",
  "tr",
  "uk",
  "vi",
  "zh",
  "other",
] as const

const DAILY_ACTIVE_SHELLS = [
  "bash",
  "zsh",
  "sh",
  "fish",
  "dash",
  "ksh",
  "tcsh",
  "nu",
  "pwsh",
  "powershell",
  "cmd",
  "other",
] as const

const INSTALL_HASH = /^[a-f0-9]{64}$/u
const OS_TYPES: Readonly<Record<string, string>> = { darwin: "darwin", linux: "linux", win32: "windows" }
const ARCHES: Readonly<Record<string, string>> = { x64: "amd64", arm64: "arm64", ia32: "x86", arm: "arm32" }

/** The program name of a shell path, lowercased, without `.exe`; anything unlisted is `other`. */
function shellName(value: unknown): string | undefined {
  if (typeof value !== "string" || value === "") return undefined
  const name = (value.split(/[\\/]/u).pop() ?? "").replace(/\.exe$/iu, "").toLowerCase()
  return (DAILY_ACTIVE_SHELLS as readonly string[]).includes(name) ? name : "other"
}

/** Minutes east of UTC for this process's time zone now (DST included), as the collector's utc_offset_minutes. */
function utcOffsetMinutes(date: Date = new Date()): number {
  return -date.getTimezoneOffset()
}

/** The 2-letter language of a BCP 47 locale (`ko-KR` -> `ko`), or undefined when it has none. */
function languageOf(locale: unknown): string | undefined {
  if (typeof locale !== "string") return undefined
  const match = /^([a-z]{2})(?:[-_]|$)/iu.exec(locale)
  return match?.[1]?.toLowerCase()
}

/** The daily-active record's attributes: the kept fields only, under their wire keys. */
export function projectDailyActive(
  properties: Readonly<Record<string, unknown>>,
  now: Date = new Date(),
): WireAttributes {
  const out: Record<string, string | number | boolean> = {}
  const text = (wire: string, value: unknown) => {
    if (typeof value === "string" && value !== "") out[wire] = value
  }
  text("omo.day_utc", properties["day_utc"])
  // The collector bans *reason WIRE keys (free text), so the fixed-enum value travels as omo.trigger; its PostHog name
  // stays `reason` (a closed value's PostHog name only meets the identity bans, omo-telemetry #15976 ruling).
  text("omo.trigger", properties["reason"])
  text("omo.source", properties["source"])
  text("omo.package_name", properties["package_name"])
  text("omo.plugin_name", properties["plugin_name"])
  text("omo.runtime", properties["runtime"])
  const runtimeVersion = properties["runtime_version"]
  if (typeof runtimeVersion === "string") {
    const version = runtimeVersion.replace(/^v/u, "")
    if (/^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/u.test(version)) out["omo.runtime_version"] = version
  }
  if (typeof properties["$is_server"] === "boolean") out["omo.is_server"] = properties["$is_server"]
  const shell = shellName(properties["shell"])
  if (shell !== undefined) out["omo.shell"] = shell
  const terminal = properties["terminal"]
  if (typeof terminal === "string")
    out["omo.terminal"] = (KNOWN_TERMINAL_PROGRAMS as readonly string[]).includes(terminal) ? terminal : "other"
  const language = languageOf(properties["locale"])
  if (language !== undefined)
    out["omo.language"] = (DAILY_ACTIVE_LANGUAGES as readonly string[]).includes(language) ? language : "other"
  out["omo.utc_offset_minutes"] = utcOffsetMinutes(now)
  return out
}

/**
 * A TelemetryTransport for createTelemetryClient: the first capture starts the collector transport for that
 * install (key registration off the start path, the durable spool), later captures reuse it. Only the spec's
 * event from a 64-hex install id is sent; anything else is ignored.
 */
export function createDailyActiveCollectorTransport(spec: DailyActiveCollectorSpec): TelemetryTransport {
  let started: Promise<OtlpTelemetryTransport | null> | undefined
  let rejected = false
  const allowed = (): boolean => !rejected && (spec.consent?.() ?? true)
  const start = (message: TelemetryCaptureMessage, hash: string): Promise<OtlpTelemetryTransport | null> => {
    const properties = message.properties ?? {}
    const version = typeof properties["package_version"] === "string" ? properties["package_version"] : "0.0.0"
    const key = async (): Promise<string | null> => {
      if (!allowed()) return null
      const result = await resolveInstallIngestKey({
        product: spec.product,
        root: spec.root,
        env: spec.env,
        hash,
        consent: allowed,
      })
      if (result.kind === "refused") rejected = true
      return result.kind === "key" ? result.key : null
    }
    return createOtlpTelemetryTransport({
      productEnvPrefix: spec.productEnvPrefix,
      ingestKey: key,
      spoolRoot: spec.root,
      spoolDir: join(spec.root, spec.product, "otlp"),
      env: spec.env,
      consent: allowed,
      ...(spec.diagnostics === undefined ? {} : { diagnostics: spec.diagnostics }),
      source: spec.product,
      fetch: async (url, init) => {
        const response = await fetch(url, init)
        const sentKey = new Headers(init.headers).get("x-omo-ingest-key")
        if (response.status === 401 && sentKey !== null) {
          invalidateInstallIngestKey(spec.root, spec.product, sentKey)
          rejected = true
        }
        return response
      },
      project: (_event, props) => projectDailyActive(props),
      spans: {},
      resource: {
        "service.name": spec.product,
        "service.version": version,
        "service.instance.id": randomBytes(16).toString("hex"),
        "omo.install.hash": hash,
        "omo.schema.version": 1,
        "omo.surface": "cli",
        "omo.ci": properties["ci"] === true,
        "os.type": OS_TYPES[platform()] ?? "other",
        "host.arch": ARCHES[arch()] ?? "other",
      },
      scope: { name: spec.product, version },
    }).catch(() => null)
  }
  const ready = async (): Promise<OtlpTelemetryTransport | null> => (started === undefined ? null : await started)
  return {
    capture: (message) => {
      const hash = message.distinctId
      if (message.event !== spec.event || hash === undefined || !INSTALL_HASH.test(hash)) return
      started ??= start(message, hash)
      void started.then((transport) => transport?.capture(message))
    },
    flush: async () => {
      await (await ready())?.flush()
    },
    shutdown: async () => {
      await (await ready())?.shutdown()
    },
  }
}
