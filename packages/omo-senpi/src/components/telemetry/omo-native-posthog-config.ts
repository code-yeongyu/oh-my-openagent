import { DEFAULT_POSTHOG_HOST, type TelemetryProductConfig } from "@oh-my-opencode/telemetry-core/injected"
import { OMO_NATIVE_PACKAGE_VERSION } from "./omo-native-version"

/**
 * The OmO Native PostHog project key and host, imported only by the telemetry senders (#15976). Kept out of
 * product-identity.ts, which the SDK runtime bundles share: a split build that puts one module in a chunk exported
 * across files cannot drop unread fields, so the key would otherwise ship in every SDK file.
 */
export const OMO_NATIVE_POSTHOG_API_KEY = "phc_r6UYQzNZcGYSzKw4PxCiVrZepGqV3dw9qcvcKtRNUWAn"

export function createOmoNativeProductConfig(): TelemetryProductConfig {
  return {
    cacheDirName: "omo-native",
    defaultApiKey: OMO_NATIVE_POSTHOG_API_KEY,
    defaultHost: DEFAULT_POSTHOG_HOST,
    eventName: "daily_active",
    packageName: "@oh-my-opencode/omo-senpi",
    packageVersion: OMO_NATIVE_PACKAGE_VERSION,
    platform: "omo-senpi",
    productEnvPrefix: "OMO_SENPI",
    productName: "omo-native",
  }
}
