import { type ComputerModel, usesCoordinateSafeImageSizing } from "@oh-my-opencode/senpi-desktop-tool"
import type { ComputerSettings } from "@oh-my-opencode/senpi-desktop-tool/registration"

/** The largest frame in whose pixels a model still aims well when a provider scales what it is shown. */
const COORDINATE_SAFE = { maxWidth: 1280, maxHeight: 896 } as const

/** How large a frame the model may be shown: the user's caps, and tighter ones for a model that needs them. */
export function captureCaps(settings: ComputerSettings, model: ComputerModel | undefined) {
  const { maxWidth, maxHeight, screenshotMaxBytes: maxBytes } = settings
  if (!usesCoordinateSafeImageSizing(model)) return { maxWidth, maxHeight, maxBytes }
  return {
    maxWidth: Math.min(maxWidth, COORDINATE_SAFE.maxWidth),
    maxHeight: Math.min(maxHeight, COORDINATE_SAFE.maxHeight),
    maxBytes,
  }
}
