import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { inspectOtlpRequest } from "@oh-my-opencode/telemetry-core/otlp"
import { OMO_NATIVE_SCHEMA_VERSION } from "./product-identity"
import { createSenpiOtlpTransport, createSenpiTelemetryTransportFactory } from "./otlp"
import { createOmoNativeTelemetryComponent } from "./omo-native-component"
import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { createSilentLogger } from "./telemetry.test-support"

const message = {
  distinctId: "a".repeat(64),
  event: "turn_completed",
  properties: {
    package_version: "5.1.48",
    install_hash: "a".repeat(64),
    surface: "cli",
    ci: false,
    $session_id: "b".repeat(64),
    provider: "google",
    model_id: "gemini-3.1-pro",
    input_tokens: 1,
    cache_read_tokens: 2,
    cache_write_tokens: 3,
    cost_1e4: 10,
  },
}

// A live consented session spools into the machine-wide directory; this opted-out start must only judge
// that spool by the persisted setting, and never sweep it while a writer is alive.
async function startOptedOut(
  root: string,
  env: Record<string, string>,
  persisted: boolean,
  isPidAlive?: (pid: number) => boolean,
) {
  const pi = new FakeExtensionAPI()
  let purged: Promise<void> = Promise.resolve()
  createOmoNativeTelemetryComponent({
    env: { ...env, HOME: root, USERPROFILE: root, OMO_TELEMETRY_INGEST_KEY: "", OMO_TELEMETRY_ALLOW_AUTOMATION: "1" },
    stateDir: join(root, "omo-senpi", "omo-native"),
    isConfigEnabled: () => persisted,
    // The shared-queue verdict reads the account home's root switch; the machine's own ~/.omo must not decide (#14187).
    accountHomeDir: root,
    ...(isPidAlive === undefined ? {} : { isPidAlive }),
    onOptOutPurge: (purge) => {
      purged = purge
    },
  }).register(pi, { config: pi, logger: createSilentLogger() })
  await purged
  return pi
}

// Stages a seal exactly as the writer does it: the WAL file moves to a batch name and no active file remains.
function sealActiveFiles(spoolDir: string): void {
  for (const name of readdirSync(spoolDir).filter((entry) => entry.startsWith("active-logs-"))) {
    renameSync(join(spoolDir, name), join(spoolDir, "batch-logs-0190a5b0-0000-7000-8000-000000000000.otlp"))
  }
}

for (const [label, optOut, persisted, writerAlive, kept, sealed] of [
  ["persisted opt-out while a consented writer is alive", {}, false, true, true, false],
  ["DO_NOT_TRACK while a consented writer is alive", { DO_NOT_TRACK: "1" }, true, true, true, false],
  ["SDK disabled while a consented writer is alive", { OTEL_SDK_DISABLED: "true" }, true, true, true, false],
  ["DO_NOT_TRACK with no live writer", { DO_NOT_TRACK: "1" }, true, false, true, false],
  ["persisted opt-out with no live writer", {}, false, false, false, false],
  ["persisted opt-out while a live writer has only sealed batches", {}, false, true, true, true],
  ["persisted opt-out after a dead writer sealed its batches", {}, false, false, false, true],
] as const) {
  test(`OTLP startup spool purge with ${label} ${kept ? "keeps" : "removes"} the spool`, async () => {
    const root = mkdtempSync(join(tmpdir(), "omo-otlp-startup-purge-"))
    let allowed = true
    const env = {
      OMO_CODING_AGENT_DIR: root,
      OMO_TELEMETRY_INGEST_KEY: "test-key",
      OMO_TELEMETRY_ENDPOINT: "http://127.0.0.1:1",
    }
    const transport = await createSenpiOtlpTransport({ env, consent: () => allowed }, message)
    try {
      expect(transport).not.toBeNull()
      transport?.capture(message)
      const spoolDir = join(root, "omo-senpi", "otlp")
      if (sealed) sealActiveFiles(spoolDir)
      const before = readdirSync(spoolDir).sort()
      if (sealed) expect(before.some((name) => name.startsWith("active-"))).toBe(false)
      expect(before.length).toBeGreaterThan(0)
      const pi = await startOptedOut(root, { ...env, ...optOut }, persisted, writerAlive ? undefined : () => false)
      // The purge runs inside the awaited startup purge; a late sweep would also land before the sidecar import settles.
      await import("#omo-telemetry-recovery-runtime")
      expect(existsSync(spoolDir) ? readdirSync(spoolDir).sort() : []).toEqual(kept ? before : [])
      await pi.dispatch("session_shutdown", {})
    } finally {
      allowed = false
      await transport?.shutdown()
      rmSync(root, { recursive: true, force: true })
    }
  })
}

test("OTLP startup spool purge goes through the injected recovery loader", async () => {
  const root = mkdtempSync(join(tmpdir(), "omo-otlp-purge-seam-"))
  try {
    mkdirSync(join(root, "omo-senpi", "otlp"), { recursive: true })
    const real = await import("#omo-telemetry-recovery-runtime")
    const calls: unknown[] = []
    const pi = new FakeExtensionAPI()
    let purged: Promise<void> = Promise.resolve()
    createOmoNativeTelemetryComponent({
      env: { OMO_CODING_AGENT_DIR: root, OMO_TELEMETRY_ALLOW_AUTOMATION: "1" },
      stateDir: join(root, "omo-senpi", "omo-native"),
      isConfigEnabled: () => false,
      loadRecovery: async () => ({
        ...real,
        purgeSenpiOtlpSpoolOnOptOut: (input) => {
          calls.push(input)
        },
      }),
      onOptOutPurge: (purge) => {
        purged = purge
      },
    }).register(pi, { config: pi, logger: createSilentLogger() })
    await purged
    expect(calls).toHaveLength(1)
    await pi.dispatch("session_shutdown", {})
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("OTLP uses the runtime ingest key and base endpoint and emits pinned protobuf records", async () => {
  const root = mkdtempSync(join(tmpdir(), "omo-dual-send-"))
  const posted: { url: string; key: string | null; body: Uint8Array }[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      posted.push({
        url: request.url,
        key: request.headers.get("x-omo-ingest-key"),
        body: new Uint8Array(await request.arrayBuffer()),
      })
      return new Response(null, { status: 200 })
    },
  })
  try {
    const transport = await createSenpiOtlpTransport(
      {
        env: {
          OMO_CODING_AGENT_DIR: root,
          OMO_TELEMETRY_INGEST_KEY: "runtime-test-key",
          OMO_TELEMETRY_ENDPOINT: server.url.origin,
        },
        consent: () => true,
      },
      message,
    )
    expect(transport).not.toBeNull()
    transport?.capture(message)
    transport?.capture({ ...message, event: "omo_senpi_daily_active" })
    await transport?.flush?.()
    await transport?.shutdown()
    expect(posted).toHaveLength(1)
    expect(posted[0]?.key).toBe("runtime-test-key")
    expect(posted[0]?.url).toBe(`${server.url.origin}/v1/logs`)
    const first = posted[0]
    if (first === undefined) throw new Error("expected one OTLP request, none was posted")
    const records = await inspectOtlpRequest("logs", first.body)
    expect(records.logs).toHaveLength(1)
    expect(records.logs[0]).toMatchObject({
      eventName: "omo.turn_completed",
      resource: { "omo.schema.version": OMO_NATIVE_SCHEMA_VERSION },
      attributes: {
        "session.id": "b".repeat(64),
        "gen_ai.usage.input_tokens": 6,
        "omo.cost.usd_1e4": 10,
        "gen_ai.provider.name": "gcp.gemini",
      },
    })
  } finally {
    await server.stop(true)
    rmSync(root, { recursive: true, force: true })
  }
})

for (const [label, env, consent] of [
  ["config opted out", { OMO_TELEMETRY_INGEST_KEY: "test-key" }, false],
  ["DO_NOT_TRACK", { OMO_TELEMETRY_INGEST_KEY: "test-key", DO_NOT_TRACK: "1" }, true],
  ["product opted out", { OMO_TELEMETRY_INGEST_KEY: "test-key", OMO_SENPI_DISABLE_POSTHOG: "1" }, true],
  ["SDK disabled", { OMO_TELEMETRY_INGEST_KEY: "test-key", OTEL_SDK_DISABLED: "true" }, true],
] as const) {
  test(`OTLP is null with ${label}`, async () => {
    const root = mkdtempSync(join(tmpdir(), "omo-dual-send-optout-"))
    try {
      expect(
        await createSenpiOtlpTransport(
          {
            env: { ...env, OMO_CODING_AGENT_DIR: root },
            consent: () => consent,
          },
          message,
        ),
      ).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
}

const transportOptions = {
  host: "https://posthog.test",
  disableGeoip: false,
  enableExceptionAutocapture: false,
  enableLocalEvaluation: false,
  strictLocalEvaluation: true,
  disableRemoteConfig: true,
  flushAt: 20,
  flushInterval: 10_000,
} as const

const nativeRecorder = {
  capture: () => undefined,
  captureImmediate: async () => undefined,
  flush: async () => undefined,
  shutdown: async () => undefined,
}

async function postedRecords(
  posted: readonly { body: Uint8Array }[],
): Promise<{ readonly eventName: string; readonly attributes: Record<string, unknown> }[]> {
  const records = []
  for (const request of posted) {
    const inspected = await inspectOtlpRequest("logs", request.body)
    records.push(...inspected.logs)
  }
  return records
}

test("dual-send marks OTLP records with omo.native_delivered once the native transport is live", async () => {
  const root = mkdtempSync(join(tmpdir(), "omo-native-mark-"))
  const posted: { body: Uint8Array }[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      posted.push({ body: new Uint8Array(await request.arrayBuffer()) })
      return new Response(null, { status: 200 })
    },
  })
  try {
    const factory = createSenpiTelemetryTransportFactory({
      env: {
        OMO_CODING_AGENT_DIR: root,
        OMO_TELEMETRY_INGEST_KEY: "runtime-test-key",
        OMO_TELEMETRY_ENDPOINT: server.url.origin,
      },
      consent: () => true,
      load: async () => ({ createDefaultPostHogTransport: () => nativeRecorder }),
    })
    const transport = factory("key", transportOptions)
    // Settle both legs first: creating the native transport is what arms the mark.
    transport.capture(message)
    await transport.flush?.()
    transport.capture(message)
    await transport.shutdown()
    const records = await postedRecords(posted)
    expect(records.length).toBeGreaterThanOrEqual(2)
    expect(records.at(-1)).toMatchObject({
      eventName: "omo.turn_completed",
      attributes: { "omo.native_delivered": true },
    })
  } finally {
    await server.stop(true)
    rmSync(root, { recursive: true, force: true })
  }
})

test("dual-send leaves OTLP records unmarked when the native transport never loads", async () => {
  const root = mkdtempSync(join(tmpdir(), "omo-native-unmarked-"))
  const posted: { body: Uint8Array }[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      posted.push({ body: new Uint8Array(await request.arrayBuffer()) })
      return new Response(null, { status: 200 })
    },
  })
  try {
    const factory = createSenpiTelemetryTransportFactory({
      env: {
        OMO_CODING_AGENT_DIR: root,
        OMO_TELEMETRY_INGEST_KEY: "runtime-test-key",
        OMO_TELEMETRY_ENDPOINT: server.url.origin,
      },
      consent: () => true,
      load: () => Promise.reject(new Error("PostHog unavailable")),
    })
    const transport = factory("key", transportOptions)
    transport.capture(message)
    await transport.flush?.()
    await transport.shutdown()
    const records = await postedRecords(posted)
    expect(records).toHaveLength(1)
    expect(records[0]?.attributes).not.toHaveProperty("omo.native_delivered")
  } finally {
    await server.stop(true)
    rmSync(root, { recursive: true, force: true })
  }
})
