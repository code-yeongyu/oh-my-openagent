import { fuzzyMatchModel } from "./model-availability"
import { normalizeModelID } from "./model-normalization"
import { parseVariantFromModelID } from "./model-string-parser"
import { isReasoningLevelOrAuto } from "./reasoning-level"
import { RULE_LEARNERS, LATEST_MODEL_BY_FAMILY, type ModelFamily } from "./latest-models"

/**
 * Runtime family matchers (#16240). A fallback rung that names the latest member of a family
 * (`LATEST_MODEL_BY_FAMILY`) resolves, on each provider, to the newest GA member that provider lists,
 * so a new release needs no code edit. Each pattern is anchored and GA-only: a `-preview`, `-beta` or
 * dated id never matches. The captured major/minor order the members; the shipped literal is both the
 * offline fallback (empty registry) and the floor (a matcher never picks an older member). `kimiK3` is
 * a deliberate previous-generation pin and has no matcher.
 */
const FAMILY_PATTERNS: Partial<Record<ModelFamily, RegExp>> = {
  claudeOpus: /^claude-opus-(\d{1,2})(?:[.-](\d{1,2}))?$/,
  claudeSonnet: /^claude-sonnet-(\d{1,2})(?:[.-](\d{1,2}))?$/,
  claudeHaiku: /^claude-haiku-(\d{1,2})(?:[.-](\d{1,2}))?$/,
  claudeFable: /^claude-fable-(\d{1,2})(?:[.-](\d{1,2}))?$/,
  gptAstra: /^gpt-(\d{1,2})(?:\.(\d{1,2}))?-astra$/,
  gptSol: /^gpt-(\d{1,2})(?:\.(\d{1,2}))?-sol$/,
  gptSolFast: /^gpt-(\d{1,2})(?:\.(\d{1,2}))?-sol-fast$/,
  gptLunaFast: /^gpt-(\d{1,2})(?:\.(\d{1,2}))?-luna-fast$/,
  glm: /^glm-(\d{1,2})(?:\.(\d{1,2}))?$/,
  glmFlash: /^glm-(\d{1,2})(?:\.(\d{1,2}))?-flash$/,
  kimi: /^(?:kimi-)?k(\d{1,2})(?:\.(\d{1,2}))?-pro$/,
  geminiPro: /^gemini-(\d{1,2})(?:\.(\d{1,2}))?-argon$/,
}

type FamilyVersion = readonly [major: number, minor: number]

const FAMILY_BY_LATEST_ID = new Map<string, ModelFamily>(
  (Object.entries(LATEST_MODEL_BY_FAMILY) as [ModelFamily, string][]).map(([family, id]) => [id, family]),
)

function bareModelId(model: string): string {
  return model.slice(model.lastIndexOf("/") + 1).toLowerCase()
}

function familyVersion(pattern: RegExp, model: string): FamilyVersion | undefined {
  const match = pattern.exec(bareModelId(model))
  if (match === null) return undefined
  return [Number(match[1]), Number(match[2] ?? 0)]
}

function compareVersions(left: FamilyVersion, right: FamilyVersion): number {
  return left[0] - right[0] || left[1] - right[1]
}

/** The family whose latest-member literal this rung names, or undefined for a pinned rung. */
function familyOfLatestModel(model: string): ModelFamily | undefined {
  const family = FAMILY_BY_LATEST_ID.get(bareModelId(model))
  return family !== undefined && FAMILY_PATTERNS[family] !== undefined ? family : undefined
}

/**
 * The newest GA member of the rung's family that `provider` lists in `available`, never older than
 * the shipped literal. Null when the rung is pinned or the provider lists no qualifying member.
 */
export function newestFamilyModelOnProvider(
  rungModel: string,
  provider: string,
  available: ReadonlySet<string>,
): string | null {
  const family = familyOfLatestModel(rungModel)
  const pattern = family === undefined ? undefined : FAMILY_PATTERNS[family]
  const floor = pattern === undefined ? undefined : familyVersion(pattern, rungModel)
  if (pattern === undefined || floor === undefined) return null

  let newest: { readonly model: string; readonly version: FamilyVersion } | undefined
  for (const model of available) {
    if (!model.startsWith(`${provider}/`)) continue
    const version = familyVersion(pattern, model.slice(provider.length + 1))
    if (version === undefined || compareVersions(version, floor) < 0) continue
    if (newest === undefined || compareVersions(version, newest.version) > 0) newest = { model, version }
  }
  return newest?.model ?? null
}

/**
 * How every chain walker matches one rung on one provider: the family's newest member first, then
 * the rung's literal spellings (`candidateModelIds`, in the caller's order) through the fuzzy matcher.
 */
export function matchFallbackRungOnProvider(
  rungModel: string,
  provider: string,
  available: Set<string>,
  candidateModelIds: readonly string[],
  fuzzyMatch: (target: string, available: Set<string>, providers?: string[]) => string | null = fuzzyMatchModel,
): string | null {
  const newest = newestFamilyModelOnProvider(rungModel, provider, available)
  if (newest !== null) return newest
  for (const modelId of candidateModelIds) {
    const match = fuzzyMatch(`${provider}/${modelId}`, available, [provider])
    if (match !== null) return match
  }
  return null
}

export function ruleLearnerId(raw: string, serviceTier?: string): string {
  const { modelID, variant } = parseVariantFromModelID(bareModelId(raw), { allowMaxSuffix: true })
  if (variant && !isReasoningLevelOrAuto(variant)) return ""
  const base = modelID.replace(/-(\d{4})(-?)(\d{2})\2(\d{2})$/, (suffix, y, _sep, m, d) => {
    const iso = y + "-" + m + "-" + d
    const stamp = Date.parse(iso)
    return Number.isFinite(stamp) && new Date(stamp).toISOString().startsWith(iso) ? "" : suffix
  })
  // Senpi can report the upstream id and the priority tier separately.
  return normalizeModelID(serviceTier === "priority" && !base.endsWith("-fast") ? base + "-fast" : base)
}

const approved = new Set(RULE_LEARNERS.map((id) => ruleLearnerId(id)))
export function canLearnRules(model: string, serviceTier?: string): boolean {
  return approved.has(ruleLearnerId(model, serviceTier))
}
