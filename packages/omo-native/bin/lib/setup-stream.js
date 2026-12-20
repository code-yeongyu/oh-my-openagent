/**
 * The detection and planning half of `omo setup` as one stream: each source is read, classified
 * and yielded on its own, in the order later sources depend on. `omo setup` and the engine's
 * onboarding scan RPC (omo-senpi `components/onboarding/scan-runtime.ts`) both consume it, so the
 * import logic exists once. Nothing is written until a caller hands the collected plans to
 * `applySetupStages`. No source opens a socket or calls a model: the model-choice stage reads the
 * engine's offline model catalog only.
 */

import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { detectHarnesses } from "./setup-detect.js"
import {
  applyCredentials,
  credentialCountEntries,
  credentialPlanEntries,
  credentialQuestion,
  opencodeOauthProviders,
  planCredentials,
} from "./setup-credentials.js"
import { applyAssets, assetCountEntries, assetPlanEntries, assetQuestion, planAssets } from "./setup-assets-import.js"
import { planOpencodeProviders } from "./setup-opencode-providers.js"
import { withCommandCodeProvider } from "./setup-commandcode.js"
import {
  applyProviders,
  planProviders,
  providerCountEntries,
  providerPlanEntries,
  providerQuestion,
} from "./setup-providers-import.js"
import {
  applyModelChoices,
  modelChoiceCountEntries,
  modelChoicePlanEntries,
  modelChoiceQuestion,
  planModelChoices,
} from "./setup-model-choices-import.js"
import { setupStageItems } from "./setup-stream-items.js"
import { untilAborted } from "./install-abort.js"

export { canonicalAgentDir } from "./agent-dir.js"

/** Every source, in stream order: a later source reads what an earlier one decided. */
export const SETUP_SOURCES = ["detect", "providers", "credentials", "assets", "model-choices"]

const NO_PROVIDERS = { providers: [], skipped: [], notices: [] }

async function settle(work) {
  try {
    return { plan: await work() }
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }
}

function stageResult(source, settled, disabled = false) {
  if (settled.error !== undefined) return { source, items: [], notices: [], plan: { pending: 0 }, error: settled.error }
  const plan = settled.plan
  return {
    source,
    items: disabled ? [] : setupStageItems(source, plan),
    notices: plan.notices ?? [],
    plan,
    ...(disabled ? { disabled: true } : {}),
  }
}

/**
 * Streams every source's plan. Custom providers (OpenCode `provider.<id>` blocks and catalog
 * providers, plus the baked Command Code preset when `CMD_API_KEY` or `COMMANDCODE_API_KEY` is
 * set) are read only with `includeCustomProviders`; without it the provider stage yields
 * disabled and empty, and a key for such a provider stays unmapped. `onSourceStart` is called
 * right before an enabled source starts reading. A source that throws yields its `error` and the
 * stream goes on with the sources after it.
 */
export async function* scanSetup(runtime, agentDir, options = {}) {
  const includeCustomProviders = options.includeCustomProviders === true
  const start = (source) => options.onSourceStart?.(source)

  start("detect")
  const detect = await settle(() => detectHarnesses(runtime))
  yield stageResult("detect", detect)

  if (includeCustomProviders) start("providers")
  let providerSource = NO_PROVIDERS
  const providers = await settle(() => {
    if (includeCustomProviders) providerSource = withCommandCodeProvider(planOpencodeProviders(runtime), runtime.env)
    return planProviders(providerSource, agentDir)
  })
  if (providers.error !== undefined) providerSource = NO_PROVIDERS
  yield stageResult("providers", providers, !includeCustomProviders)

  start("credentials")
  // A provider the custom-provider stage described (carried or refused with its reason) is reported there only.
  const described = new Set([...providerSource.providers.map((item) => item.id), ...providerSource.skipped])
  yield stageResult("credentials", await settle(() => planCredentials(runtime, join(agentDir, "auth.json"), described)))

  start("assets")
  yield stageResult("assets", await settle(() => planAssets({ runtime, agentDir })))

  start("model-choices")
  let planChoices
  const modelChoices = await settle(() => {
    planChoices = modelChoicesReplanner(runtime, agentDir, opencodeOauthProviders(runtime))
    return planChoices(providers.plan?.result.added ?? [])
  })
  yield { ...stageResult("model-choices", modelChoices), ...(planChoices === undefined ? {} : { replan: planChoices }) }
}

/**
 * The replanner the plans keep for as long as their scan is retained. It is built outside the stream so it closes over
 * only what replanning reads: a closure made inside the stream keeps the stream's whole scope, the caller's
 * `onSourceStart` included, and with it whatever session asked for the scan.
 */
function modelChoicesReplanner(runtime, agentDir, oauthProviders) {
  return (customProviders) => planModelChoices({ runtime, agentDir, customProviders, oauthProviders })
}

/**
 * Drains a stream into the detect inventory and the stage plans `omo setup` renders and applies.
 * The CLI cannot summarize a partial plan, so the first failed source is rethrown.
 */
export async function collectSetupPlans(stream) {
  const plans = {}
  let inventory = { harnesses: [] }
  for await (const result of stream) {
    if (result.error !== undefined) throw result.error
    if (result.source === "detect") inventory = result.plan
    else if (result.source === "model-choices") {
      plans.modelChoices = result.plan
      plans.planChoices = result.replan
    } else plans[result.source] = result.plan
  }
  return { inventory, plans }
}

/**
 * One line of \`omo setup --dry-run\` or of the counts after an apply, from its typed entry: a list of ids (\`none\` when
 * empty) or a number.
 * @param {{ key: string, value: number | readonly string[] }} entry
 */
export function setupEntryText(entry) {
  if (typeof entry.value === "number") return `${entry.key}: ${entry.value}`
  return `${entry.key}: ${entry.value.length > 0 ? entry.value.join(", ") : "none"}`
}

/**
 * In apply order: the model-choice stage runs last because a default model or category may name a
 * custom provider the stage before it carries. `present` stages report counts after the run. A
 * stage whose source failed has no plan and is never applied.
 */
export function setupStages(plans) {
  return [
    {
      id: "credentials",
      plan: plans.credentials,
      present: plans.credentials !== undefined && !plans.credentials.malformed,
      entries: credentialPlanEntries,
      countEntries: credentialCountEntries,
      question: credentialQuestion,
      apply: (plan, options) => applyCredentials(plan, options),
    },
    {
      id: "assets",
      plan: plans.assets,
      present: plans.assets?.present === true,
      entries: assetPlanEntries,
      countEntries: assetCountEntries,
      question: assetQuestion,
      apply: (plan, options) => applyAssets(plan, options),
    },
    {
      id: "providers",
      plan: plans.providers,
      present: plans.providers?.present === true,
      entries: providerPlanEntries,
      countEntries: providerCountEntries,
      question: providerQuestion,
      apply: (plan, options) => applyProviders(plan, options),
    },
    {
      id: "model-choices",
      plan: plans.modelChoices,
      present: plans.modelChoices?.present === true,
      entries: modelChoicePlanEntries,
      countEntries: modelChoiceCountEntries,
      question: modelChoiceQuestion,
      apply: (plan, options) => applyModelChoices(plan, options),
    },
  ]
}

/** Thrown by `applySetupStages` when its `staleGuard` finds a target that changed since planning. */
export class SetupStaleError extends Error {
  constructor(paths, applied) {
    super(`setup targets changed since planning: ${paths.join(", ")}`)
    this.name = "SetupStaleError"
    this.paths = paths
    this.applied = applied
  }
}

// Every plan holds the bytes its target had when it was read. A target whose content hash no longer
// matches would be overwritten with the scan-time copy, so it counts as stale; an absent file is its
// own expected state, and mtime alone never decides anything.
function targetDigest(bytes) {
  return createHash("sha256")
    .update(bytes === undefined ? "\0absent" : bytes)
    .digest("hex")
}

function staleTarget(path, expectedBytes) {
  let current
  try {
    current = readFileSync(path, "utf8")
  } catch {
    current = undefined
  }
  return targetDigest(current) !== targetDigest(expectedBytes)
}

// A skill directory planned as new is stale once anything exists at its path: it is a directory, so
// reading it as a file would always look absent (#10496 review).
function staleAbsentPath(path) {
  return existsSync(path)
}

/**
 * The target paths of the given stages whose content changed since their plans read them. Paths in
 * `written` were rewritten by an earlier stage of the same apply (the credentials stage and the
 * provider keys share auth.json), so they are not the user's change and do not count (#10496 review).
 */
export function staleSetupTargets(plans, stageIds, written = new Set()) {
  const changed = new Set()
  const mark = (path, expectedBytes) => {
    if (written.has(resolve(path))) return
    if (staleTarget(path, expectedBytes)) changed.add(path)
  }
  const markAbsent = (path) => {
    if (written.has(resolve(path))) return
    if (staleAbsentPath(path)) changed.add(path)
  }
  for (const id of stageIds) {
    if (id === "credentials") {
      const plan = plans.credentials
      if (plan === undefined || plan.malformed || plan.pending === 0) continue
      mark(plan.target, plan.current?.bytes)
    } else if (id === "assets") {
      const plan = plans.assets
      if (plan?.present !== true || plan.pending === 0) continue
      if (plan.result.target.malformed !== true) mark(plan.paths.mcp, plan.result.target.bytes)
      for (const skill of plan.result.skills.added) markAbsent(join(plan.paths.skills, skill.name))
    } else if (id === "providers") {
      const plan = plans.providers
      if (plan?.present !== true || plan.pending === 0) continue
      if (plan.models.malformed !== true) mark(plan.paths.models, plan.models.bytes)
      if ((plan.result.keys?.length ?? 0) > 0) mark(plan.paths.auth, plan.authBytes)
    } else if (id === "model-choices") {
      const plan = plans.modelChoices
      if (plan?.present !== true || plan.pending === 0) continue
      for (const item of plan.items) {
        if (item.state === "pending" && item.target.malformed !== true) mark(item.target.path, item.target.text)
      }
    }
  }
  return [...changed]
}

/** The files a stage writes when it applies (resolved), so later stages of one apply can tell them apart. */
function stageWrittenPaths(plans, id) {
  if (id === "credentials") return plans.credentials?.target === undefined ? [] : [plans.credentials.target]
  if (id === "assets")
    return plans.assets?.paths?.mcp === undefined
      ? []
      : [
          plans.assets.paths.mcp,
          ...(plans.assets.result?.skills?.added ?? []).map((skill) => join(plans.assets.paths.skills, skill.name)),
        ]
  if (id === "providers")
    return [plans.providers?.paths?.models, plans.providers?.paths?.auth].filter((path) => path !== undefined)
  if (id === "model-choices")
    return (plans.modelChoices?.items ?? []).map((item) => item.target?.path).filter((path) => path !== undefined)
  return []
}

/** True when any of the given stages would write into a credential store. */
export function authWritesPending(plans, stageIds) {
  const ids = new Set(stageIds)
  const credentials =
    ids.has("credentials") &&
    plans.credentials !== undefined &&
    !plans.credentials.malformed &&
    plans.credentials.pending > 0
  const keys = ids.has("providers") && plans.providers !== undefined && (plans.providers.result?.keys?.length ?? 0) > 0
  return credentials || keys
}

/**
 * Applies every stage `confirm` accepts and returns the ids it applied. A declined provider stage
 * leaves models.json as it is, so the model choices are re-planned against it rather than against
 * providers that will not exist; the notices that re-plan adds go to `report`. `options.writeAuth`
 * routes credential additions through a locked credential store instead of the CLI's direct writer,
 * and `options.staleGuard`, re-checked right before each write, refuses a stage whose target
 * changed since planning by throwing `SetupStaleError`.
 */
// The stages an apply had written and the stage it faulted in, per thrown error, kept beside the error rather than on
// it: the error a command prints stays exactly what the stage threw.
const APPLY_FAULTS = new WeakMap()

/** Which stages \`applySetupStages\` had applied when \`error\` left it, and the stage that threw; undefined otherwise. */
export function setupApplyFault(error) {
  return typeof error === "object" && error !== null ? APPLY_FAULTS.get(error) : undefined
}

export async function applySetupStages(plans, confirm, report = () => {}, options = {}) {
  const applied = new Set()
  // Files this apply already rewrote: a later stage's stale check must not mistake them for a
  // user's change (the credentials stage and the provider keys share auth.json; #10496 review).
  const written = new Set()
  for (const stage of setupStages(plans)) {
    try {
      if (
        stage.id === "model-choices" &&
        stage.plan !== undefined &&
        plans.planChoices !== undefined &&
        (plans.providers?.pending ?? 0) > 0 &&
        !applied.has("providers")
      ) {
        const shown = new Set(plans.modelChoices.notices)
        // The replan is a wait inside the apply: with the call's signal (options.signal) it ends on it, before any write.
        const replan = plans.planChoices([])
        plans.modelChoices = await (options.signal === undefined ? replan : untilAborted(replan, options.signal))
        stage.plan = plans.modelChoices
        for (const notice of plans.modelChoices.notices) if (!shown.has(notice)) report(notice)
      }
      if (stage.plan === undefined || stage.plan.pending === 0) continue
      if (!(await confirm(stage))) continue
      if (options.staleGuard !== undefined) {
        const stale = options.staleGuard(stage.id, written)
        if (stale !== undefined && stale.length > 0) throw new SetupStaleError(stale, [...applied])
      }
      await stage.apply(stage.plan, { ...options, report })
      applied.add(stage.id)
      for (const path of stageWrittenPaths(plans, stage.id)) written.add(resolve(path))
    } catch (error) {
      if (typeof error === "object" && error !== null && !APPLY_FAULTS.has(error))
        APPLY_FAULTS.set(error, { applied: [...applied], stage: stage.id })
      throw error
    }
  }
  return applied
}
