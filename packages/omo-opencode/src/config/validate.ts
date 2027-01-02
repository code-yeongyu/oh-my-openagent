import { dirname, isAbsolute, join, relative } from "node:path"
import { setSkillSourceProvenance } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/config-source-discovery"
import { knownUserSkillRoots } from "@oh-my-opencode/skills-loader-core/opencode-skill-loader/skill-provenance"
import { detectWorktreePath } from "@oh-my-opencode/skills-loader-core/shared/project-discovery-dirs"

import { keepUserLimits, omoConfigDiagnosticLines, type OmoConfigEnv } from "@oh-my-opencode/omo-config-core"
import type * as z from "zod"

import { applyDisabledProviders } from "../shared/disabled-providers"
import { log } from "../shared/logger"
import { loadOmoOpenCodeConfigChain, type OmoOpenCodeConfigView } from "../plugin-config/omo-config-chain"
import { mergeConfigs } from "../plugin-config/config-merger"
import { addIgnoredAgentOverrideWarnings } from "../plugin-config/ignored-agent-override-warnings"
import { findUnknownKeyPaths } from "../plugin-config/unknown-key-diagnostics"
import { prunePluginView } from "./prune-plugin-view"
import { OhMyOpenCodeConfigSchema, type OhMyOpenCodeConfig } from "./schema"

export type PluginConfigValidation = {
  readonly valid: boolean
  readonly messages: readonly string[]
  /** One line per value that was ignored while the rest of its file still loaded. */
  readonly warnings: readonly string[]
  readonly path: string | null
  readonly config: OhMyOpenCodeConfig
  /** A config file that exists could not be read or parsed, so its settings are missing from `config`. */
  readonly unreadable: boolean
}

type LoadedConfigView = {
  readonly config: Partial<OhMyOpenCodeConfig>
  readonly messages: readonly string[]
  readonly path: string
  readonly warnings: readonly string[]
}

function shortPath(configPath: string): string {
  const candidate = relative(process.cwd(), configPath)
  return candidate.length > 0 ? candidate : configPath
}

function formatIssuePath(path: readonly PropertyKey[]): string {
  const formatted = path.map((segment) => String(segment)).join(".")
  return formatted.length > 0 ? formatted : "<root>"
}

function schemaMessages(
  configPath: string,
  rawConfig: Record<string, unknown>,
  issues: readonly z.core.$ZodIssue[],
): readonly string[] {
  const validationMessages = issues.map(
    (issue) => `${shortPath(configPath)}: ${formatIssuePath(issue.path)}: ${issue.message}`,
  )
  const unknownKeyMessages = findUnknownKeyPaths(OhMyOpenCodeConfigSchema, rawConfig).map(
    (path) => `${shortPath(configPath)}: Unknown config key: ${formatIssuePath(path)}`,
  )
  return [...validationMessages, ...unknownKeyMessages]
}

function parseConfig(rawConfig: Record<string, unknown>): Partial<OhMyOpenCodeConfig> {
  let config: Partial<OhMyOpenCodeConfig> = {}
  for (const [key, value] of Object.entries(rawConfig)) {
    const result = OhMyOpenCodeConfigSchema.safeParse({ [key]: value })
    if (!result.success) continue
    const section = Object.entries(result.data).find(([parsedKey]) => parsedKey === key)
    if (section !== undefined) config = Object.assign(config, Object.fromEntries([section]))
  }
  return config
}

function parseConfigView(view: OmoOpenCodeConfigView, homeDir: string | undefined): LoadedConfigView {
  const pruned = prunePluginView({ config: view.config, homeDir, keyPrefix: view.keyPrefix, path: view.path })
  return {
    config: parseConfig(pruned.config),
    messages: schemaMessages(view.path, view.config, pruned.issues),
    path: view.path,
    warnings: pruned.warnings,
  }
}

function mergeViews(views: readonly LoadedConfigView[]): OhMyOpenCodeConfig {
  let config = OhMyOpenCodeConfigSchema.parse({})
  for (const view of views) {
    config = mergeConfigs(config, view.config)
  }
  return config
}

/**
 * What a project's block says about other keys replaces these sections as a whole; the values only the user sets, and
 * the limits they set for an agent, stay.
 */
function keepUserSettings(config: OhMyOpenCodeConfig, own: OhMyOpenCodeConfig): OhMyOpenCodeConfig {
  const kept: OhMyOpenCodeConfig = {
    ...config,
    git_master: { ...config.git_master, git_env_prefix: own.git_master.git_env_prefix },
    ...(config.monitor === undefined
      ? {}
      : { monitor: { ...config.monitor, allowed_commands: own.monitor?.allowed_commands } }),
    ...(config.model_capabilities === undefined
      ? {}
      : { model_capabilities: { ...config.model_capabilities, source_url: own.model_capabilities?.source_url } }),
  }
  const { agents, categories } = keepUserLimits(own, kept)
  return {
    ...kept,
    ...parseConfig({
      ...(agents === undefined ? {} : { agents }),
      ...(categories === undefined ? {} : { categories }),
    }),
  }
}

function protectUserFields(config: OhMyOpenCodeConfig, userConfig: Partial<OhMyOpenCodeConfig>): OhMyOpenCodeConfig {
  const userMcpEnvAllowlist = userConfig?.mcp_env_allowlist ?? []
  const userPlaywrightMcpArgs = userConfig?.browser_automation_engine?.playwright_mcp_args
  const browserAutomationEngine =
    config.browser_automation_engine === undefined
      ? undefined
      : (() => {
          const { playwright_mcp_args: _projectPlaywrightMcpArgs, ...browser } = config.browser_automation_engine
          return browser
        })()

  return {
    ...config,
    // A project's `openclaw` block replaces the user's, but all it can say is that OpenClaw stays off here.
    ...(config.openclaw === undefined
      ? {}
      : { openclaw: { ...(userConfig.openclaw ?? config.openclaw), enabled: config.openclaw.enabled } }),
    mcp_env_allowlist: userMcpEnvAllowlist,
    ...(browserAutomationEngine === undefined
      ? {}
      : {
          browser_automation_engine:
            userPlaywrightMcpArgs === undefined
              ? browserAutomationEngine
              : { ...browserAutomationEngine, playwright_mcp_args: userPlaywrightMcpArgs },
        }),
  }
}

function materializeAgentModelChains(config: OhMyOpenCodeConfig): OhMyOpenCodeConfig {
  if (config.agents === undefined) return config

  let changed = false
  const agents = Object.fromEntries(
    Object.entries(config.agents).map(([name, agent]) => {
      if (agent?.models === undefined) return [name, agent]

      const [primary, ...fallbacks] = agent.models
      const {
        models: _models,
        model: _model,
        fallback_models: _fallbackModels,
        reasoning: _reasoning,
        variant: _variant,
        reasoningEffort: _reasoningEffort,
        temperature: _temperature,
        top_p: _topP,
        maxTokens: _maxTokens,
        thinking: _thinking,
        ...rest
      } = agent
      const primarySettings = primary === undefined ? {} : typeof primary === "string" ? { model: primary } : primary
      changed = true
      return [
        name,
        {
          ...rest,
          ...primarySettings,
          fallback_models: fallbacks,
          ...(agent.models_distribution === "round_robin" ? { models: agent.models } : {}),
        },
      ]
    }),
  ) as typeof config.agents

  return changed ? { ...config, agents } : config
}

const START_WORK_DEPRECATION_MESSAGE =
  'config key "start_work" is deprecated, rename to "ulw_execute" - will be removed next release'

let deprecationWarningSink: (message: string) => void = log

export function _setDeprecationWarningSinkForTesting(sink: (message: string) => void): void {
  deprecationWarningSink = sink
}

export function _resetDeprecationWarningSinkForTesting(): void {
  deprecationWarningSink = log
}

function warnLegacyUlwExecuteKey(views: readonly OmoOpenCodeConfigView[]): void {
  for (const view of views) {
    if (!Object.hasOwn(view.config, "start_work")) continue
    deprecationWarningSink(`[config] ${shortPath(view.path)}: ${START_WORK_DEPRECATION_MESSAGE}`)
  }
}

function migrateLegacyUlwExecuteKey(config: OhMyOpenCodeConfig): OhMyOpenCodeConfig {
  const legacy = config.start_work
  if (legacy === undefined || config.ulw_execute !== undefined) return config

  return { ...config, ulw_execute: legacy }
}

function migrateRalphLoopConfig(config: OhMyOpenCodeConfig): OhMyOpenCodeConfig {
  const legacy = config.ralph_loop
  if (legacy === undefined) return config

  const enabled = typeof legacy.enabled === "boolean" ? legacy.enabled : undefined
  const defaultMaxIterations =
    typeof legacy.default_max_iterations === "number" ? legacy.default_max_iterations : undefined
  if (enabled === undefined && defaultMaxIterations === undefined) return config

  log("[config] ralph_loop is deprecated and will be removed in a future release. Use goal instead.")
  const existingGoal = config.goal
  return {
    ...config,
    goal: {
      enabled: existingGoal?.enabled ?? enabled ?? false,
      auto_start: existingGoal?.auto_start ?? false,
      default_max_iterations: existingGoal?.default_max_iterations ?? defaultMaxIterations ?? 100,
    },
  }
}

export function validatePluginConfig(
  directory: string,
  environment: OmoConfigEnv = process.env,
): PluginConfigValidation {
  const chain = loadOmoOpenCodeConfigChain(directory, environment)
  const homeDir = environment.HOME ?? environment.USERPROFILE
  const views = chain.views.map((view) => parseConfigView(view, homeDir))
  // A deprecated key still loads and still applies, so it is a notice, not a validation failure:
  // counting it here would make `valid` false and report a working config as invalid in doctor.
  // An ignored invalid value is the same: the rest of its file loads, so it is a warning.
  const failing = chain.diagnostics.filter(
    (diagnostic) => diagnostic.kind !== "deprecated-keys" && diagnostic.kind !== "invalid-value",
  )
  const chainMessages = failing.map((diagnostic) => `${shortPath(diagnostic.path)}: ${diagnostic.message}`)
  const messages = [...chainMessages, ...views.flatMap((view) => view.messages)]
  const warnings = [
    ...omoConfigDiagnosticLines(
      chain.diagnostics.flatMap((diagnostic) => (diagnostic.kind === "invalid-value" ? [diagnostic] : [])),
      { homeDir },
    ),
    ...views.flatMap((view) => view.warnings),
  ]
  const firstFailingView = views.find((view) => view.messages.length > 0)
  const firstView = views[0]
  const userConfig = parseConfig(
    prunePluginView({ config: chain.protectedUserView, homeDir, keyPrefix: "", path: "" }).config,
  )
  const userViews = views.filter((_view, index) => chain.views[index]?.scope === "user")
  const merged = keepUserSettings(mergeViews(views), mergeViews(userViews))
  const config = applyDisabledProviders(materializeAgentModelChains(protectUserFields(merged, userConfig)))
  warnLegacyUlwExecuteKey(chain.views)
  if (config.skills) {
    const owner = chain.views.findLast((view) => Object.hasOwn(view.config, "skills"))
    const userRoots = [...knownUserSkillRoots()]
    for (const view of chain.views.filter((candidate) => candidate.scope === "user")) {
      const settings = OhMyOpenCodeConfigSchema.safeParse({ skills: view.config.skills })
      const skills = settings.success ? settings.data.skills : undefined
      if (!skills || Array.isArray(skills)) continue
      for (const source of skills.sources ?? []) {
        const path = typeof source === "string" ? source : source.path
        if (/^https?:\/\//.test(path)) continue
        userRoots.push(
          path.startsWith("~/")
            ? join(homeDir ?? "", path.slice(2))
            : isAbsolute(path)
              ? path
              : join(dirname(view.path), path),
        )
      }
    }
    setSkillSourceProvenance(config.skills, {
      kind: owner?.scope === "user" ? "user" : "project-auto",
      selectedRoot: owner ? dirname(owner.path) : directory,
      projectRoot: detectWorktreePath(directory) ?? directory,
      userRoots,
    })
  }
  addIgnoredAgentOverrideWarnings(config)

  return {
    valid: messages.length === 0,
    messages,
    warnings,
    path: failing[0]?.path ?? firstFailingView?.path ?? firstView?.path ?? null,
    config: migrateRalphLoopConfig(migrateLegacyUlwExecuteKey(config)),
    unreadable: chain.diagnostics.some((diagnostic) => diagnostic.kind === "read" || diagnostic.kind === "parse"),
  }
}
