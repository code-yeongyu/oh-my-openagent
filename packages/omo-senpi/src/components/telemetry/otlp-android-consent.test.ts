import { afterEach, beforeEach, expect, test } from "bun:test"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSenpiOtlpTransport } from "./otlp"

// Platform contract (#15978, LEAD condition): Android is admitted to the collector path, so it must honour exactly the
// opt-outs and the consent switch the desktop platforms do: an opted-out Android sends nothing and spools nothing.
const message = { distinctId: "a".repeat(64), event: "turn_completed", properties: { package_version: "5.1.48" } }
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")
let root = ""

beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "android", configurable: true })
  root = mkdtempSync(join(tmpdir(), "omo-otlp-android-"))
})

afterEach(() => {
  if (realPlatform !== undefined) Object.defineProperty(process, "platform", realPlatform)
  rmSync(root, { recursive: true, force: true })
})

test("#given Android with consent and an ingest key #then the collector transport starts (the platform is admitted)", async () => {
  const transport = await createSenpiOtlpTransport(
    {
      env: {
        OMO_CODING_AGENT_DIR: root,
        OMO_TELEMETRY_INGEST_KEY: "test-key",
        OMO_TELEMETRY_ENDPOINT: "http://127.0.0.1:9",
      },
      consent: () => true,
    },
    message,
  )
  expect(transport).not.toBeNull()
  await transport?.shutdown()
})

for (const [label, env, consent] of [
  ["config opted out", {}, false],
  ["DO_NOT_TRACK", { DO_NOT_TRACK: "1" }, true],
  ["product opted out", { OMO_SENPI_DISABLE_POSTHOG: "1" }, true],
  ["SDK disabled", { OTEL_SDK_DISABLED: "true" }, true],
] as const) {
  test(`#given Android with ${label} #then nothing is sent and nothing is spooled`, async () => {
    const transport = await createSenpiOtlpTransport(
      {
        env: {
          ...env,
          OMO_CODING_AGENT_DIR: root,
          OMO_TELEMETRY_INGEST_KEY: "test-key",
          OMO_TELEMETRY_ENDPOINT: "http://127.0.0.1:9",
        },
        consent: () => consent,
      },
      message,
    )
    expect(transport).toBeNull()
    expect(existsSync(join(root, "omo-senpi", "otlp"))).toBe(false)
  })
}
