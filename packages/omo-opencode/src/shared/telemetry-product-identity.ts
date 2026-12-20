import type { TelemetryProductConfig } from "@oh-my-opencode/telemetry-core"
import packageJson from "../../../../package.json" with { type: "json" }
import { CACHE_DIR_NAME, PLUGIN_NAME, PUBLISHED_PACKAGE_NAME } from "./plugin-identity"

export function createOpencodeTelemetryProductConfig(): TelemetryProductConfig {
  return {
    cacheDirName: CACHE_DIR_NAME,
    eventName: "omo_daily_active",
    packageName: PUBLISHED_PACKAGE_NAME,
    packageVersion: packageJson.version,
    platform: "oh-my-opencode",
    productEnvPrefix: "OMO",
    productName: PUBLISHED_PACKAGE_NAME,
    additionalProperties: {
      plugin_name: PLUGIN_NAME,
    },
  }
}
