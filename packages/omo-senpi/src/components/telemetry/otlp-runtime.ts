import { randomBytes } from "node:crypto"
import { arch, platform, release } from "node:os"
import { join } from "node:path"
import {
  createOtlpTelemetryTransport,
  invalidateInstallIngestKey,
  isOtlpTelemetryEnabled,
  resolveInstallIngestKey,
  type OtlpTelemetryTransport,
  type OtlpWireProjection,
} from "@oh-my-opencode/telemetry-core/otlp"
import type { TelemetryCaptureMessage, TelemetryTransport } from "@oh-my-opencode/telemetry-core"
import { resolveAgentHome } from "../agent-home/resolve-agent-home"
import { isOtlpEvent, OTLP_SPANS, projectOtlpEvent } from "./otlp-projection"
import type { TransportInput } from "./otlp"
import { OMO_NATIVE_SCHEMA_VERSION } from "./product-identity"

/**
 * The dual-send dedupe (#15811): while the native PostHog transport is live, every record carries
 * omo.native_delivered, so the collector's PostHog relay does not mirror the record the native sink
 * already delivered. Unmarked records (the native sidecar never loaded) keep the mirrored copy,
 * which stays that session's only PostHog row.
 */
function withNativeDeliveryMark(input: TransportInput): OtlpWireProjection {
  return (event, properties) => {
    const attributes = projectOtlpEvent(event, properties)
    if (input.isNativeDelivered?.() === true && isOtlpEvent(event)) attributes["omo.native_delivered"] = true
    return attributes
  }
}

const INSTALL_HASH = /^[a-f0-9]{64}$/u

/** Registration and the sender are both behind the same consent gate; PostHog is independent. */
export async function createSenpiOtlpTransport(
  input: TransportInput,
  message: TelemetryCaptureMessage,
): Promise<TelemetryTransport | null> {
  const allowed = (): boolean => {
    try {
      return isOtlpTelemetryEnabled({ env: input.env, productEnvPrefix: "OMO_SENPI" }) && input.consent()
    } catch {
      return false
    }
  }
  if (!isOtlpEvent(message.event) || !allowed()) return null
  const spoolRoot = resolveAgentHome({ env: input.env })
  const explicitKey = input.env["OMO_TELEMETRY_INGEST_KEY"]?.trim()
  // An explicitly empty key is an off switch, as in the desktop sender.
  if (explicitKey === "") return null
  if (!explicitKey && !INSTALL_HASH.test(message.distinctId)) return null
  const properties = message.properties ?? {}
  const version = typeof properties["package_version"] === "string" ? properties["package_version"] : "0.0.0"
  const os = platform()
  const machineArch = arch()
  let rejected = false
  let stopping: Promise<void> | undefined
  let transport: OtlpTelemetryTransport | null = null
  // Do not await: shutdown's final flush may be waiting on the very send that found the key refused.
  const stop = (): void => {
    rejected = true
    stopping ??= transport?.shutdown()
  }
  // Asked by the sender before every send: registration never blocks startup, and while the collector cannot
  // register this install the records wait in the spool (bounded, oldest evicted first) instead of being lost.
  const installKey = async (): Promise<string | null> => {
    if (rejected || !allowed()) return null
    const result = await resolveInstallIngestKey({
      product: "omo-senpi",
      root: spoolRoot,
      env: input.env,
      hash: message.distinctId,
      consent: allowed,
    })
    if (result.kind === "refused") stop()
    return result.kind === "key" ? result.key : null
  }
  transport = await createOtlpTelemetryTransport({
    productEnvPrefix: "OMO_SENPI",
    ingestKey: explicitKey || installKey,
    spoolRoot,
    spoolDir: join(spoolRoot, "omo-senpi", "otlp"),
    env: input.env,
    consent: input.consent,
    diagnostics: input.diagnostics,
    source: input.source,
    ...(explicitKey
      ? {}
      : (() => {
          // Keep in-flight batches local while the core transport's shutdown settles.
          return {
            fetch: async (url: string, init: RequestInit) => {
              if (rejected) return new Response(null, { status: 401 })
              const response = await fetch(url, init)
              const sentKey = new Headers(init.headers).get("x-omo-ingest-key")
              if (response.status === 401 && sentKey !== null) {
                invalidateInstallIngestKey(spoolRoot, "omo-senpi", sentKey)
                stop()
              }
              return response
            },
          }
        })()),
    project: withNativeDeliveryMark(input),
    spans: OTLP_SPANS,
    resource: {
      "service.name": "omo-senpi",
      "service.version": version,
      "service.instance.id": randomBytes(16).toString("hex"),
      "omo.install.hash": message.distinctId,
      "omo.schema.version": OMO_NATIVE_SCHEMA_VERSION,
      "omo.surface": properties["surface"] === "desktop" ? "desktop" : "cli",
      "omo.ci": properties["ci"] === true,
      "os.type": os === "win32" ? "windows" : os,
      "os.version": release().match(/^\d+(?:\.\d+){1,3}/u)?.[0] ?? "0.0",
      "host.arch":
        ({ x64: "amd64", arm64: "arm64", ia32: "x86", arm: "arm32" } as Readonly<Record<string, string>>)[
          machineArch
        ] ?? "other",
      "telemetry.sdk.name": "omo-otel-minimal",
      "telemetry.sdk.language": "nodejs",
      "telemetry.sdk.version": "1.0.0",
    },
    scope: { name: "omo-senpi", version },
    shutdownTimeoutMs: 500,
  })
  if (transport === null) return null
  const started = transport
  if (!explicitKey) void installKey()
  return {
    ...started,
    async flush() {
      await (stopping ?? started.flush())
      await stopping
    },
    shutdown: () => stopping ?? started.shutdown(),
    capture(value) {
      if (!rejected && isOtlpEvent(value.event)) started.capture(value)
    },
    async captureImmediate(value) {
      if (rejected) throw new Error("OTLP install key was refused; the pending event stays for a later run")
      await started.captureImmediate(value)
    },
  }
}
