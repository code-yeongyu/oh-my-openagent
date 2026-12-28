import type { Refused } from "../omo-senpi/src/components/omo-sdk/terminal-check/check"
import { agentMarkerSet } from "../omo-senpi/src/components/omo-sdk/terminal-check/hosts"

// The rollout holds of the security design (section 10) for the CLI verbs that print to a terminal today
// (`omo account token`, `omo account export`, `omo sync enable`, `omo sync recover`, `omo sync ownership use`, and `omo sync approve`, whose accept takes the same check). A held context keeps today's print only where nothing
// points to an agent harness. One of our own panes is never held. This lives in the CLI package on purpose: the SDK's
// calls have no behaviour today, so a hold gives them nothing, and no SDK module may import this one.

const HELD_CLASSES = new Set(["multiplexer", "remote_login", "editor_terminal", "unlisted"])

export function heldForShippedVerb(
  refusal: Refused,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): "today" | "refuse" {
  if (agentMarkerSet(env)) return "refuse"
  // Retired on Linux by the change that admitted its first terminal hosts (the security owner's ruling on #15644).
  if (platform === "linux") return "refuse"
  if (refusal.reason === "platform_unsupported") return "today"
  if (refusal.reason !== "holder_unlisted" || refusal.holder_class === undefined) return "refuse"
  return HELD_CLASSES.has(refusal.holder_class) ? "today" : "refuse"
}
