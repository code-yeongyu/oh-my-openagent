import type { TierDecision } from "./consent-file"

/** The flag of Senpi's permission system. An extension can read only a flag that it registers too. */
export const PERMISSION_FLAG = "permission"

/** What Senpi tells an extension about its permission rules. It has no call that answers for one permission. */
export interface PermissionSource {
  /** The user's settings and those of a trusted project, merged. */
  getSettings?(): { readonly permission?: unknown }
  getFlag(name: string): boolean | string | undefined
  getPermissionPreset?(): string | undefined
}

export interface ComputerRules {
  readonly read: TierDecision
  readonly exec: TierDecision
}

interface Rule {
  readonly permission: string
  readonly pattern: string
  readonly decision: TierDecision
}

/** An action that is not exactly one of the three is never an approval. */
function decisionOf(action: unknown): TierDecision {
  return action === "allow" || action === "deny" ? action : "ask"
}

function settingsRules(permission: unknown): Rule[] {
  if (typeof permission !== "object" || permission === null) return []
  return Object.entries(permission).flatMap(([name, value]) =>
    typeof value === "object" && value !== null
      ? Object.entries(value).map(([pattern, action]) => ({ permission: name, pattern, decision: decisionOf(action) }))
      : [{ permission: name, pattern: "*", decision: decisionOf(value) }],
  )
}

/** `tool=action` or `tool:pattern=action`, separated by commas. */
function flagRules(flag: boolean | string | undefined): Rule[] {
  if (typeof flag !== "string") return []
  return flag.split(",").flatMap((entry) => {
    const [, permission, pattern = "*", action] = /^([^:=]+)(?::([^=]+))?=(.+)$/.exec(entry.trim()) ?? []
    if (permission === undefined || action === undefined) return []
    return [{ permission: permission.trim(), pattern: pattern.trim(), decision: decisionOf(action.trim()) }]
  })
}

function matches(value: string, pattern: string): boolean {
  const source = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".")
  return new RegExp(`^${source}$`, "s").test(value)
}

const lastFor = (rules: readonly Rule[], tier: keyof ComputerRules) =>
  rules.findLast(({ permission, pattern }) => matches("computer", permission) && matches(tier, pattern))?.decision

/**
 * What the user's rules say about looking at the desktop and about using it. Input is never allowed without a rule that
 * says so: full access and an allowed eval are none. An allow in the settings counts in full access only, because a
 * stricter preset of the project may override it and Senpi does not say so. Where this is stricter than Senpi, the user
 * is asked once more.
 */
export function computerRules(pi: PermissionSource): ComputerRules {
  const isFullAccess = pi.getPermissionPreset?.() === "full-access"
  const settings = settingsRules(pi.getSettings?.().permission)
  const flag = flagRules(pi.getFlag(PERMISSION_FLAG))
  const decide = (tier: keyof ComputerRules, unsaid: TierDecision): TierDecision => {
    const said = lastFor(settings, tier) ?? unsaid
    return lastFor(flag, tier) ?? (said === "allow" && !isFullAccess ? "ask" : said)
  }
  return { read: decide("read", "allow"), exec: decide("exec", "ask") }
}
