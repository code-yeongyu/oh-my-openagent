import type { ComponentContext, OmoSenpiComponent, SenpiExtensionAPI } from "../../extension/types"
import { createNativeBadgeStatus, resolveNativeBadgeText } from "./footer-badge"

export function createNativeBadgeComponent(options: { env?: NodeJS.ProcessEnv } = {}): OmoSenpiComponent {
  return {
    name: "native-badge",
    register(pi: SenpiExtensionAPI, _ctx: ComponentContext): void {
      const badge = createNativeBadgeStatus(resolveNativeBadgeText(options.env ?? process.env))
      const publish = (_payload: unknown, eventCtx: unknown): undefined => {
        // Check if the turn ended in a provider_error; if so, clear the badge
        // instead of publishing to avoid showing internal code alongside user-facing errors.
        const hasError = _payload && typeof _payload === "object"
          && (_payload["stopReason"] === "error" || _payload["type"] === "provider_error")
        if (hasError) {
          badge.clear(eventCtx)
        } else {
          badge.publish(eventCtx)
        }
        return undefined
      }
      pi.on("session_start", publish)
      pi.on("agent_settled", publish)
    },
  }
}

export {
  NATIVE_BADGE_DEV_BUILD_TEXT,
  NATIVE_BADGE_STATUS_KEY,
  NATIVE_BADGE_TEXT,
  createNativeBadgeStatus,
  resolveNativeBadgeText,
} from "./footer-badge"
