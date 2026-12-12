import { shouldDisableTelemetry } from "@oh-my-opencode/telemetry-core"

import { createCodexTelemetryProductConfig } from "./product-identity"

export function shouldDisablePostHog(): boolean {
  return shouldDisableTelemetry({
    productEnvPrefix: createCodexTelemetryProductConfig().productEnvPrefix,
  })
}
