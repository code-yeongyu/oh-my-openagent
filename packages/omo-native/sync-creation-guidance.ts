import type { PhraseKeyBlocker } from "../memory-core/src/sync/genesis/phrase-gate"

export const RUN_IT_YOURSELF = "Run `omo sync enable` yourself in a terminal."

const DESKTOP_SETUP = "To set up your first device, use the OmO desktop app on a device that supports passkey setup."
export const CREATION_UNAVAILABLE = `Recovery setup is unavailable in this CLI. ${DESKTOP_SETUP}`

export const phraseCreationGuidance = {
  disabled: `Recovery phrase setup is disabled in this CLI. ${DESKTOP_SETUP}`,
  "service-floor-off":
    "OmO could not confirm that the service accepts recovery phrases for this account. First-device setup stopped. Try again later.",
  "no-surface": RUN_IT_YOURSELF,
}

/** The one command that removes another device from the account; `omo remote devices` only lists them. */
const SIGN_OUT = "sign that device out with `omo account devices revoke <id>` (`omo account devices` lists the ids)"

const kindLabel = (kind: string): string => {
  if (kind === "desktop") return "desktop app"
  if (kind === "cli") return "CLI"
  return kind
}

const deviceTag = (blocker: Pick<PhraseKeyBlocker, "label" | "kind">): string => {
  const kind = kindLabel(blocker.kind.trim())
  return kind.length > 0 ? `${blocker.label} (${kind})` : blocker.label
}

const datePart = (iso: string): string => {
  const trimmed = iso.trim()
  const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed)
  return match?.[1] ?? (trimmed.length > 0 ? trimmed : "an unknown date")
}

/**
 * Renders a per-device phrase-setup blocker (#16125): names the device kind and exact reason,
 * never claiming "older than 5.1.74" unless the service positively reported `older_client`.
 */
export const describePhraseBlocker = (blocker: PhraseKeyBlocker): string => {
  const tag = deviceTag(blocker)
  const seen = datePart(blocker.lastSyncAt)
  switch (blocker.reason) {
    case "older_client":
      return `Update OmO on ${tag} first (its last sync request came from an omo older than 5.1.74), then run \`omo sync enable\` again.`
    case "never_synced":
      return `${tag} has sync on but hasn't synced since ${seen}. Open OmO there so it syncs, or ${SIGN_OUT}, then run \`omo sync enable\` again.`
    case "duplicate_record":
      return `${tag} is a second record with this name, last seen ${seen}. To remove the stale record, ${SIGN_OUT}, then run \`omo sync enable\` again.`
    default:
      return `${tag} is blocking recovery phrase setup (last seen ${seen}). Update OmO there and let it sync, or ${SIGN_OUT}, then run \`omo sync enable\` again.`
  }
}

/** Fallback when only a device label is known without structured blocker metadata (#16125). */
export const updateDeviceFirst = (label: string): string =>
  `${label} is blocking recovery phrase setup. Update OmO there and let it sync, or ${SIGN_OUT}, then run \`omo sync enable\` again.`
