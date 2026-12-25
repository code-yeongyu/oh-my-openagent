import { mkdir, readFile, rm } from "node:fs/promises"
import { dirname } from "node:path"
import { ensureAgentConfig, removeStaleManagedAgentBlocks } from "./codex-config-agents"
import { writeCodexConfig } from "./codex-config-atomic-write"
import { planLibrarianRetirement } from "./retired-managed-agent-purge"
import { ensureFeatureEnabled, removeFeature } from "./codex-config-features"
import {
  ensureMarketplaceBlock,
  hasMarketplaceBlock,
  legacyMarketplaceNames,
  removeMarketplaceBlock,
  removeStaleMarketplaceHookStateBlocks,
  removeStaleMarketplacePluginBlocks,
} from "./codex-config-marketplaces"
import { ensureAutonomousPermissions } from "./codex-config-permissions"
import { ensureHookTrusted, ensureOmoBuiltinMcpPolicies, ensurePluginEnabled } from "./codex-config-plugins"
import { applyReasoningOverride, ensureCodexReasoningConfig } from "./codex-config-reasoning"
import { readCodexModelCatalog } from "./codex-model-catalog"
import { removeUnsupportedCodexMultiAgentModeConfig } from "./codex-multi-agent-mode-config"
import { ensureCodexMultiAgentV2Config, resolveCodexMultiAgentVersion } from "./codex-multi-agent-v2-config"
import type { CodexAgentConfig, CodexInstallPlatform, CodexMarketplaceSource, TrustedHookState } from "./types"

export async function updateCodexConfig(input: {
  readonly configPath: string
  readonly repoRoot: string
  readonly marketplaceName: string
  readonly marketplaceSource: CodexMarketplaceSource
  readonly pluginNames: readonly string[]
  readonly platform?: CodexInstallPlatform
  readonly gitBashEnabled?: boolean
  readonly trustedHookStates?: readonly TrustedHookState[]
  readonly agentConfigs?: readonly CodexAgentConfig[]
  readonly autonomousPermissions?: boolean
  readonly preserveMarketplaceSource?: boolean
  /** Unified omo config reasoning level; overrides the catalog's model_reasoning_effort (off maps to none). */
  readonly reasoning?: string
}): Promise<void> {
  await mkdir(dirname(input.configPath), { recursive: true })
  let config: string
  try {
    config = await readFile(input.configPath, "utf8")
  } catch (error) {
    if (!isMissingFileError(error)) throw error
    config = ""
  }

  const pluginSet = new Set(input.pluginNames)
  for (const legacyMarketplaceName of legacyMarketplaceNames(input.marketplaceName)) {
    config = removeMarketplaceBlock(config, legacyMarketplaceName)
    config = removeStaleMarketplacePluginBlocks(config, legacyMarketplaceName, new Set())
    config = removeStaleMarketplaceHookStateBlocks(config, legacyMarketplaceName, new Set())
  }
  config = removeStaleMarketplacePluginBlocks(config, input.marketplaceName, pluginSet)
  config = removeStaleMarketplaceHookStateBlocks(config, input.marketplaceName, pluginSet)
  const roles = new Set((input.agentConfigs ?? []).map((agentConfig) => agentConfig.name))
  config = removeStaleManagedAgentBlocks(config, roles)
  config = ensureFeatureEnabled(config, "plugins")
  config = ensureFeatureEnabled(config, "plugin_hooks")
  // Codex enables multi_agent by default (0.118+; omo already needs 0.130+ for plugin_hooks) and now deprecates
  // the key, warning on every start while it is set. Drop it whatever its value so sub-agents stay on (#16429).
  config = removeFeature(config, "multi_agent")
  config = removeFeature(config, "child_agents_md")
  config = removeUnsupportedCodexMultiAgentModeConfig(config)
  config = ensureCodexReasoningConfig(
    config,
    applyReasoningOverride(await readCodexModelCatalog(input.repoRoot), input.reasoning),
  )
  config = ensureCodexMultiAgentV2Config(config, {
    multiAgentVersion: resolveCodexMultiAgentVersion(config, input.configPath),
  })
  if (input.autonomousPermissions === true) config = ensureAutonomousPermissions(config)
  if (!(input.preserveMarketplaceSource === true && hasMarketplaceBlock(config, input.marketplaceName))) {
    config = ensureMarketplaceBlock(config, input.marketplaceName, input.marketplaceSource)
  }
  for (const pluginName of input.pluginNames) {
    config = ensurePluginEnabled(config, `${pluginName}@${input.marketplaceName}`)
  }
  config = ensureOmoBuiltinMcpPolicies(config, input)
  for (const state of input.trustedHookStates ?? []) {
    config = ensureHookTrusted(config, state)
  }
  for (const agentConfig of input.agentConfigs ?? []) {
    config = ensureAgentConfig(config, agentConfig)
  }

  const retirement =
    input.marketplaceName === "sisyphuslabs" && pluginSet.has("omo") && roles.has("explorer") && !roles.has("librarian")
      ? await planLibrarianRetirement(config, dirname(input.configPath))
      : undefined
  await writeCodexConfig(input.configPath, `${(retirement?.config ?? config).trimEnd()}\n`)
  if (retirement?.removeAfterWrite) await rm(retirement.removeAfterWrite, { force: true })
}

function isMissingFileError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT"
}
