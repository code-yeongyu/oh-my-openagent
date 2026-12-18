import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "bun:test"

import { recordOmoNativeConsent } from "./omo-native-consent"
import { isOmoNativeTelemetryEnabled } from "./omo-native-session"
import { getOmoNativeStateDir } from "./product-identity"
import { withTempAgentDir } from "./telemetry.test-support"

// The one persisted off-switch (#15899): `telemetry.enabled: false` at the root of the user's ~/.omo/omo.jsonc is a
// hard off for the CLI and for the engines the Desktop app spawns (OMO_PROFILE=omo-desktop), whatever a profile or a
// project file says. Consent is recorded as accepted, so only the config decides.
function consentedEnv(home: string, extra: Record<string, string> = {}) {
  const env = {
    POSTHOG_API_KEY: "test-api-key",
    SENPI_CODING_AGENT_DIR: join(home, ".omo", "agent"),
    HOME: home,
    USERPROFILE: home,
    OMO_TELEMETRY_ALLOW_AUTOMATION: "1",
    ...extra,
  }
  recordOmoNativeConsent(getOmoNativeStateDir(env), "accepted")
  return env
}

function writeConfig(dir: string, config: unknown): void {
  mkdirSync(join(dir, ".omo"), { recursive: true })
  writeFileSync(join(dir, ".omo", "omo.jsonc"), JSON.stringify(config))
}

const DESKTOP_ACCEPTED = { profiles: { "omo-desktop": { telemetry: { enabled: true } } } }

describe("omo-native: the user's root telemetry switch", () => {
  it("#given the Desktop's accepted profile and no root switch #when an omo-desktop engine reads the gate #then telemetry is on", async () => {
    await withTempAgentDir(async (home) => {
      writeConfig(home, DESKTOP_ACCEPTED)
      const env = consentedEnv(home, { OMO_PROFILE: "omo-desktop" })

      // The event's cwd is the sandbox home, so the project-config walk never climbs into the machine's own ~/.omo (#14187).
      expect(isOmoNativeTelemetryEnabled({}, { cwd: home }, env)).toBe(true)
    })
  })

  it("#given only telemetry.enabled false in ~/.omo/omo.jsonc #when the CLI reads the gate #then telemetry is off", async () => {
    await withTempAgentDir(async (home) => {
      writeConfig(home, { telemetry: { enabled: false } })

      expect(isOmoNativeTelemetryEnabled({}, { cwd: home }, consentedEnv(home))).toBe(false)
    })
  })

  it("#given the root switch off and the Desktop's accepted profile #when an omo-desktop engine reads the gate #then telemetry is off", async () => {
    await withTempAgentDir(async (home) => {
      writeConfig(home, { telemetry: { enabled: false }, ...DESKTOP_ACCEPTED })
      const env = consentedEnv(home, { OMO_PROFILE: "omo-desktop" })

      expect(isOmoNativeTelemetryEnabled({}, { cwd: home }, env)).toBe(false)
    })
  })

  it("#given the root switch off and a project file enabling telemetry #when a session there reads the gate #then telemetry is off", async () => {
    await withTempAgentDir(async (home) => {
      writeConfig(home, { telemetry: { enabled: false } })
      const project = join(home, "work", "repo")
      writeConfig(project, { telemetry: { enabled: true } })

      expect(isOmoNativeTelemetryEnabled({}, { cwd: project }, consentedEnv(home))).toBe(false)
    })
  })
})
