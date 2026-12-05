/// <reference types="bun-types" />

import { afterEach, beforeEach, describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { TelemetryCaptureMessage, TelemetryTransportFactory } from "@oh-my-opencode/telemetry-core"
import { isolateTelemetryEnv } from "../../../../test-support/telemetry-env.test-helpers"

// The one persisted off-switch (#15899): `telemetry.enabled: false` at the root of ~/.omo/omo.jsonc turns the
// OpenCode plugin and its CLI off with no `[opencode].telemetry` key and no environment opt-out.
let restoreEnv: () => void
let root: string

async function clientsWith(config: unknown | undefined) {
  const home = join(root, "home")
  if (config !== undefined) {
    mkdirSync(join(home, ".omo"), { recursive: true })
    writeFileSync(join(home, ".omo", "omo.jsonc"), JSON.stringify(config))
  }
  process.env.HOME = home
  const captured: TelemetryCaptureMessage[] = []
  const transport: TelemetryTransportFactory = () => ({
    capture: (message) => {
      captured.push(message)
    },
    shutdown: async () => undefined,
  })
  const posthog: typeof import("./posthog") = await import(`./posthog?switch=${Date.now()}-${Math.random()}`)
  posthog.__setTransportFactoryForTesting(transport)
  posthog.__setActivityStateProviderForTesting(() => ({ dayUTC: "2026-11-30", captureDaily: true }))
  return { captured, posthog }
}

describe("OpenCode telemetry: the user's root switch", () => {
  beforeEach(() => {
    restoreEnv = isolateTelemetryEnv()
    root = mkdtempSync(join(tmpdir(), "omo-opencode-switch-"))
    process.env.XDG_DATA_HOME = join(root, "data")
    process.env.POSTHOG_API_KEY = "test-api-key"
  })

  afterEach(() => {
    restoreEnv()
    rmSync(root, { recursive: true, force: true })
  })

  it("#given no switch #when the CLI and the plugin record activity #then both are sent", async () => {
    const { captured, posthog } = await clientsWith(undefined)

    posthog.createCliPostHog().trackActive("run_started")
    posthog.createPluginPostHog().trackActive("plugin_loaded")

    expect(captured).toHaveLength(2)
  })

  it("#given only telemetry.enabled false in ~/.omo/omo.jsonc #when the CLI and the plugin record activity #then nothing is sent", async () => {
    const { captured, posthog } = await clientsWith({ telemetry: { enabled: false } })

    posthog.createCliPostHog({ configEnabled: true }).trackActive("run_started")
    posthog.createPluginPostHog().trackActive("plugin_loaded")

    expect(captured).toHaveLength(0)
    expect(posthog.shouldDisablePostHog(process.env, undefined)).toBe(true)
  })
})
