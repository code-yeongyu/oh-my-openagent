import { isPermissionPreset, presetWithin } from "../../thread/contracts/permission-presets"
import type { OmoFailure } from "../contract"
/** Only the existing trusted preset is read: this guard never provides a connector create implementation. */
export function checkConnectorPreset(
  preset: unknown,
  readMode: (() => string | undefined) | undefined,
): OmoFailure["error"] | undefined {
  if (typeof preset !== "string" || !isPermissionPreset(preset)) return undefined
  try {
    if (presetWithin(preset, readMode?.())) return undefined
  } catch {
    return {
      code: "internal_error",
      message: "The connector permission preset could not be read.",
      next_action: "Check the connector binding and retry.",
    }
  }
  return {
    code: "scope_denied",
    message: "The requested permission preset is wider than the connector's trusted preset.",
    next_action: "Keep or narrow the permission preset.",
    details: { reason: "permission_preset_wider" },
  }
}
