/**
 * Which task categories the user's providers serve, for `omo doctor` and the `omo setup` summary.
 *
 * The model list is the pinned engine's own: its ModelRuntime, built the way the engine's
 * `auth-check --no-refresh` builds it (read-only credentials, in-memory model cache, no network),
 * so auth.json, models.json custom providers and provider env keys count exactly as a session
 * counts them, and nothing is written. The classification is the spawn path's resolver, reached
 * through the bundled `plugin/runtime/category-coverage/index.js` (category-coverage-entry.ts).
 * Both are fail-open: any error yields no coverage, never a failed command.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, relative, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { finding } from "./diagnostics-findings.js"
import { nativePluginRoot } from "./package-paths.js"

export const COVERAGE_RUNTIME = join("plugin", "runtime", "category-coverage", "index.js")

async function loadEngine() {
  const coverage = await import("@code-yeongyu/senpi/model-coverage")
  return {
    ModelRuntime: coverage.ModelRuntime,
    AuthStorage: coverage.AuthStorage,
    ReadOnlyAuthStorage: coverage.ReadOnlyAuthStorage,
    InMemoryCodingAgentModelsStore: coverage.InMemoryCodingAgentModelsStore,
    SettingsManager: coverage.SettingsManager,
    registerAnthropicSubscription: coverage.registerAnthropicSubscriptionExtension,
    loadAnthropicSubscriptionSettings: coverage.loadAnthropicSubscriptionProviderSettings,
  }
}

// anthropic-subscription is the one chain provider a builtin extension registers instead of the
// catalog. Its registration carries its own availability check (stored accounts,
// CLAUDE_CODE_OAUTH_TOKEN* env tokens, an opted-in ambient Claude login), so the provider config
// is captured from the extension itself and registered on the runtime, as a session does. The
// extension's commands and session hooks are not needed here and are dropped. Its settings are
// read from the inspected agent dir (the extension's default reads the engine's own default dir).
function extensionProviders(register, cwd) {
  const providers = []
  const capture = (name, config) => {
    providers.push([name, config])
  }
  // The extension reads the session's absolute cwd (senpi 2026.10.25-1 refuses to register without one).
  register(
    new Proxy({}, { get: (_, key) => (key === "cwd" ? cwd : key === "registerProvider" ? capture : () => undefined) }),
  )
  return providers
}

export async function loadCoverageRuntime(pluginRoot) {
  return import(pathToFileURL(join(pluginRoot, relative("plugin", COVERAGE_RUNTIME))).href)
}

/**
 * @typedef {{ provider: string, id: string }} EngineModel
 * @typedef {{
 *   agentDir: string,
 *   authEntries?: Record<string, unknown>,
 *   modelsDocument?: Record<string, unknown>,
 *   cwd?: string,
 *   loadEngine?: () => Promise<any>,
 * }} EngineModelsInput
 * @param {EngineModelsInput} input `authEntries` / `modelsDocument` stand in for auth.json /
 *   models.json (a setup plan's post-import view); absent, the agent dir's files are read.
 * @returns {Promise<EngineModel[]>}
 */
export async function engineAvailableModels(input) {
  const engine = await (input.loadEngine ?? loadEngine)()
  const credentials =
    input.authEntries === undefined
      ? new engine.ReadOnlyAuthStorage(join(input.agentDir, "auth.json"))
      : engine.AuthStorage.inMemory(input.authEntries)
  const scratch = input.modelsDocument === undefined ? undefined : mkdtempSync(join(tmpdir(), "omo-coverage-"))
  try {
    const modelsPath = scratch === undefined ? join(input.agentDir, "models.json") : join(scratch, "models.json")
    if (scratch !== undefined) writeFileSync(modelsPath, JSON.stringify(input.modelsDocument), { mode: 0o600 })
    const runtime = await engine.ModelRuntime.create({
      credentials,
      modelsPath,
      modelsStore: new engine.InMemoryCodingAgentModelsStore(),
      allowModelNetwork: false,
    })
    const cwd = input.cwd ?? process.cwd()
    const readSettings = () =>
      engine.loadAnthropicSubscriptionSettings(engine.SettingsManager.create(cwd, input.agentDir))
    for (const [name, config] of extensionProviders(
      (pi) => engine.registerAnthropicSubscription(pi, { readSettings }),
      resolve(cwd),
    )) {
      await runtime.registerProvider(name, config, { refresh: false })
    }
    return (await runtime.getAvailable()).map((model) => ({ provider: model.provider, id: model.id }))
  } finally {
    if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * @typedef {{ name: string, providers: string[], unlistedProviderModel?: string }} UnusableCategory
 * @typedef {{ usable: string[], unusable: UnusableCategory[] }} CategoryCoverage
 * @typedef {{
 *   models: EngineModel[],
 *   cwd: string,
 *   env: Record<string, string | undefined>,
 *   pinnedCategories?: string[],
 *   loadRuntime?: () => Promise<any>,
 * }} CoverageInput
 * @param {CoverageInput} input
 * @returns {Promise<CategoryCoverage>}
 */
export async function categoryCoverage(input) {
  const runtime = await (input.loadRuntime?.() ?? loadCoverageRuntime(nativePluginRoot(input.env)))
  return runtime.categoryCoverage({
    models: input.models,
    cwd: input.cwd,
    env: input.env,
    pinnedCategories: input.pinnedCategories ?? [],
  })
}

function total(coverage) {
  return coverage.usable.length + coverage.unusable.length
}

// The category-unavailable notice's wording (omo-senpi components/task/category-unavailable-warning.ts).
export function gapLine(gap) {
  if (gap.unlistedProviderModel !== undefined) {
    const gateway = gap.unlistedProviderModel.slice(0, gap.unlistedProviderModel.indexOf("/"))
    return `Category "${gap.name}" is unavailable: only ${gateway}, which its chain does not list, serves its models, and omo never bills a builtin category to an unlisted provider. Connect one of its providers (${gap.providers.join(", ")}) with /login <provider>, or opt in with categories.${gap.name}.model = "${gap.unlistedProviderModel}" in omo.json.`
  }
  if (gap.providers.length === 0) {
    return `Category "${gap.name}" has no usable model: your connected providers serve none of its fallback-chain models. Pin categories.${gap.name}.model in omo.json.`
  }
  return `Category "${gap.name}" has no usable model: none of its fallback-chain providers are connected (${gap.providers.join(", ")}). Connect one with /login <provider>, or pin categories.${gap.name}.model in omo.json.`
}

/** @param {CategoryCoverage} coverage */
export function coverageFindings(coverage) {
  const counts = { usable: coverage.usable, total: total(coverage) }
  if (coverage.unusable.length === 0)
    return [
      finding(
        "task-categories",
        "ok",
        `task categories: all ${total(coverage)} usable with your connected providers`,
        counts,
      ),
    ]
  const usable = coverage.usable.length > 0 ? ` (${coverage.usable.join(", ")})` : ""
  return [
    finding(
      "task-categories",
      "warn",
      `task categories: ${coverage.usable.length} of ${total(coverage)} usable with your connected providers${usable}`,
      counts,
    ),
    ...coverage.unusable.map((gap) => finding("task-categories", "warn", gapLine(gap), { gap })),
  ]
}

/** The setup summary's `categories` row parts. @param {CategoryCoverage} coverage */
/**
 * The setup summary's categories row as typed items: how many builtin categories these providers serve, then one item
 * per category none of them serves.
 * @param {CategoryCoverage} coverage
 */
export function coverageSummaryItems(coverage) {
  const kind = "category"
  if (coverage.unusable.length === 0)
    return [{ class: "categories", kind, state: "all_usable", count: total(coverage) }]
  return [
    {
      class: "categories",
      kind,
      state: "usable",
      count: coverage.usable.length,
      total: total(coverage),
      ids: coverage.usable,
    },
    ...coverage.unusable.map((gap) => ({
      class: "categories",
      kind,
      state: "unavailable",
      id: gap.name,
      providers: gap.providers,
      ...(gap.unlistedProviderModel === undefined ? {} : { unlisted_provider_model: gap.unlistedProviderModel }),
    })),
  ]
}

/**
 * @typedef {{
 *   agentDir: string,
 *   cwd?: string,
 *   env?: Record<string, string | undefined>,
 *   pluginRoot?: string,
 *   loadEngine?: () => Promise<any>,
 *   loadRuntime?: () => Promise<any>,
 * }} DoctorCoverageOptions
 * @param {DoctorCoverageOptions} options
 * @returns {Promise<import("./diagnostics-contract").DiagnosticFinding[]>}
 */
export async function doctorCoverageFindings(options) {
  try {
    // The runtime first: a payload without it fails fast, before the engine import.
    const runtime = await (options.loadRuntime?.() ??
      loadCoverageRuntime(options.pluginRoot ?? nativePluginRoot(options.env)))
    const cwd = options.cwd ?? process.cwd()
    const models = await engineAvailableModels({ agentDir: options.agentDir, cwd, loadEngine: options.loadEngine })
    const coverage = await categoryCoverage({
      models,
      cwd,
      env: options.env ?? process.env,
      loadRuntime: async () => runtime,
    })
    return coverageFindings(coverage)
  } catch {
    return []
  }
}

/**
 * Coverage for what setup's plan leaves behind: auth.json with the keys the credential and
 * custom-provider stages add, models.json with the providers they add, omo.json with the category
 * pins the model-choice stage writes. Undefined when that view cannot be composed or computed.
 *
 * @typedef {{
 *   agentDir: string,
 *   home: string,
 *   env: Record<string, string | undefined>,
 *   plans: any,
 *   cwd?: string,
 *   loadEngine?: () => Promise<any>,
 *   loadRuntime?: () => Promise<any>,
 * }} SetupCoverageInput
 * @param {SetupCoverageInput} input
 * @returns {Promise<CategoryCoverage | undefined>}
 */
export async function setupCoverage(input) {
  try {
    const { credentials, providers, modelChoices } = input.plans
    if (credentials.malformed || providers.models.malformed) return undefined
    const runtime = await (input.loadRuntime?.() ?? loadCoverageRuntime(nativePluginRoot(input.env, input.home)))
    const authEntries = { ...credentials.current.entries }
    for (const item of [...credentials.result.additions, ...providers.result.keys])
      authEntries[item.provider] ??= { type: "api_key", key: item.key }
    const added = providers.result.added
    const modelsDocument =
      added.length === 0
        ? undefined
        : {
            ...providers.models.document,
            providers: {
              ...providers.models.document.providers,
              ...Object.fromEntries(added.map((provider) => [provider.id, provider.config])),
            },
          }
    const cwd = input.cwd ?? process.cwd()
    const models = await engineAvailableModels({
      agentDir: input.agentDir,
      authEntries,
      modelsDocument,
      cwd,
      loadEngine: input.loadEngine,
    })
    const pinnedCategories = modelChoices.items
      .filter((item) => item.kind === "categories" && item.state === "pending")
      .map((item) => item.name)
    return await categoryCoverage({
      models,
      cwd,
      env: { ...input.env, HOME: input.home },
      pinnedCategories,
      loadRuntime: async () => runtime,
    })
  } catch {
    return undefined
  }
}
