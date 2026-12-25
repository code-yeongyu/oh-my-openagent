import { MicroFeatureRegistry, composeFeatures } from "./kernel/composer.ts"
import { resolveEffectivePortDataDir } from "./kernel/data-migration.ts"
import { canonicalAgentDir, resolvePortDataDir } from "./kernel/paths.ts"
import { loadDurableConfig, mergePortConfig } from "./kernel/config.ts"
import type { V1Plugin, V1PluginInput } from "./kernel/host-types.ts"
import type { ComposerDeps } from "./kernel/context.ts"
import {
  createAccountFeature,
  createBoulderFeature,
  createBrowserFeature,
  createCommentCheckerFeature,
  createComputerUseFeature,
  createFallbackFeature,
  createGoalFeature,
  createHashlineFeature,
  createIsolationFeature,
  createKibitzerFeature,
  createKeywordModesFeature,
  createLifecycleFeature,
  createDeviceRelayProtocolFeature,
  createDeviceBootstrapFeature,
  createColdWakeFeature,
  createDesktopToolkitFeature,
  createBrowserBridgeFeature,
  createRelayFeature,
  createRemoteSessionsFeature,
  createLaneRuntimeFeature,
  createTermGatewayFeature,
  createDoriLanesFeature,
  createDoriGateFeature,
  createDoriWatchersFeature,
  createArgvSttRunner,
  createDoriMessengerFeature,
  createMeshPairingFeature,
  createRemoteExecFeature,
  createFleetFeature,
  createBunshinFeature,
  createBtwSideFeature,
  createMeshVaultFeature,
  createMonitorFeature,
  createHermesConfigSchemaFeature,
  createHermesProfilesFeature,
  createHermesEnvFeature,
  createHermesSecretStoreFeature,
  createHermesApprovalsFeature,
  createHermesProvidersFeature,
  createHermesCredentialPoolFeature,
  createHermesAuthFlowsFeature,
  createHermesWireAdaptersFeature,
  createHermesAuxRouterFeature,
  createHermesModelCatalogFeature,
  createHermesUsageBillingFeature,
  createHermesAcpBridgeFeature,
  createHermesEndpointDetectFeature,
  createHermesStateDbFeature,
  createHermesMemoryLayersFeature,
  createHermesMemoryProvidersFeature,
  createHermesEpisodicSearchFeature,
  createHermesRetentionFeature,
  createHermesDispatchFeature,
  createHermesPromptAssemblyFeature,
  createHermesLearningLoopFeature,
  createHermesAgentLoopFeature,
  createHermesCompactionFeature,
  createHermesToolRegistryFeature,
  createHermesToolsFilesFeature,
  createHermesToolsWebMediaFeature,
  createHermesToolsSkillsMemoryFeature,
  createHermesToolsDelegationFeature,
  createHermesToolsKanbanFeature,
  createHermesToolsTerminalFeature,
  createHermesToolsDesktopFeature,
  createHermesToolsA2aFeature,
  createHermesSkillsIndexFeature,
  createHermesSkillsAuthoringFeature,
  createHermesSkillsHubFeature,
  createHermesSkillsCuratorFeature,
  createHermesCronStoreFeature,
  createHermesCronEngineFeature,
  createHermesDelegationFeature,
  createHermesKanbanFeature,
  createHermesBlueprintsFeature,
  createHermesManagedWorkersFeature,
  createHermesGatewayCoreFeature,
  createHermesGatewayPipelineFeature,
  createHermesApiServerFeature,
  createHermesWebhooksFeature,
  createHermesHostedRoomsFeature,
  createHermesPlatformsFeature,
  createHermesVoicePipelineFeature,
  createHermesRelayBotsFeature,
  createHermesImageGenFeature,
  createHermesVideoGenFeature,
  createHermesWebSearchFeature,
  createHermesBrowserCloudFeature,
  createHermesBrowserSupervisorFeature,
  createHermesTerminalBackendsFeature,
  createHermesExecuteCodeFeature,
  createHermesComputerUseFeature,
  createHermesSpeechFeature,
  createHermesMcpClientFeature,
  createHermesVisionAnalyzeFeature,
  createHermesVideoAnalyzeFeature,
  createHermesTuiGatewayFeature,
  createHermesWebDashboardFeature,
  createHermesDesktopBridgeFeature,
  createHermesAcpFeature,
  createHermesBackupFeature,
  createHermesStartupUpdateFeature,
  createHermesSandboxGuardsFeature,
  createLspFeature,
  createMemoryFeature,
  createMultiAccountFeature,
  createOpenclawFeature,
  createOrchestrationFeature,
  createPlannerFeature,
  createRulesInjectorFeature,
  createSkillsRuntimeFeature,
  createSyncFeature,
  createTeamsFeature,
  createFileTelemetryTransport,
  createTelemetryFeature,
  createTmuxFeature,
  createUlwExecuteFeature,
  createUlwLoopFeature,
  createUlwResearchFeature,
  createWorkflowDagFeature,
} from "./features/index.ts"
import type { MicroFeature } from "./kernel/micro-feature.ts"
import {
  MODEL_SWITCHER_KEY,
  createHostModelSwitcher,
  createV2ModelSwitcher,
  type SwitchModelPort,
} from "./features/fallback-isolation.ts"

export const PLUGIN_ID = "omo-opencode-port"

export function allMicroFeatures(): MicroFeature[] {
  const rec = (f: unknown): MicroFeature => f as MicroFeature
  return [
    rec(createKeywordModesFeature()),
    rec(createPlannerFeature()),
    rec(createUlwExecuteFeature()),
    rec(createUlwResearchFeature()),
    rec(createUlwLoopFeature()),
    rec(createWorkflowDagFeature()),
    rec(createOrchestrationFeature()),
    rec(createTeamsFeature()),
    rec(createGoalFeature()),
    rec(createBoulderFeature()),
    rec(createMemoryFeature()),
    rec(createKibitzerFeature()),
    rec(createComputerUseFeature()),
    rec(createBrowserFeature()),
    rec(createAccountFeature()),
    rec(createSyncFeature()),
    rec(createMultiAccountFeature()),
    rec(createSkillsRuntimeFeature()),
    rec(createLspFeature()),
    rec(createHashlineFeature()),
    rec(createRulesInjectorFeature()),
    rec(createCommentCheckerFeature()),
    rec(createTmuxFeature()),
    rec(createOpenclawFeature()),
    rec(createTelemetryFeature({
      transport: createFileTelemetryTransport(canonicalAgentDir()),
    })),
    rec(createLifecycleFeature()),
    rec(createFallbackFeature()),
    rec(createIsolationFeature()),
    rec(createDeviceRelayProtocolFeature()),
    rec(createDeviceBootstrapFeature()),
    rec(createColdWakeFeature()),
    rec(createDesktopToolkitFeature()),
    rec(createBrowserBridgeFeature()),
    rec(createRelayFeature()),
    rec(createRemoteSessionsFeature()),
    rec(createLaneRuntimeFeature()),
    rec(createTermGatewayFeature()),
    rec(createDoriLanesFeature()),
    rec(createDoriGateFeature()),
    rec(createDoriWatchersFeature()),
    rec(createDoriMessengerFeature({ fetchFn: fetch, sttRunner: createArgvSttRunner() })),
    rec(createMeshPairingFeature()),
    rec(createRemoteExecFeature()),
    rec(createFleetFeature()),
    rec(createBunshinFeature()),
    rec(createMeshVaultFeature()),
    rec(createMonitorFeature()),
    rec(createBtwSideFeature()),
    rec(createHermesConfigSchemaFeature()),
    rec(createHermesProfilesFeature()),
    rec(createHermesEnvFeature()),
    rec(createHermesSecretStoreFeature()),
    rec(createHermesApprovalsFeature()),
    rec(createHermesProvidersFeature()),
    rec(createHermesCredentialPoolFeature()),
    rec(createHermesAuthFlowsFeature()),
    rec(createHermesWireAdaptersFeature()),
    rec(createHermesAuxRouterFeature()),
    rec(createHermesModelCatalogFeature()),
    rec(createHermesUsageBillingFeature()),
    rec(createHermesAcpBridgeFeature()),
    rec(createHermesEndpointDetectFeature()),
    rec(createHermesStateDbFeature()),
    rec(createHermesMemoryLayersFeature()),
    rec(createHermesMemoryProvidersFeature()),
    rec(createHermesEpisodicSearchFeature()),
    rec(createHermesRetentionFeature()),
    rec(createHermesDispatchFeature()),
    rec(createHermesPromptAssemblyFeature()),
    rec(createHermesLearningLoopFeature()),
    rec(createHermesAgentLoopFeature()),
    rec(createHermesCompactionFeature()),
    rec(createHermesToolRegistryFeature()),
    rec(createHermesToolsFilesFeature()),
    rec(createHermesToolsWebMediaFeature()),
    rec(createHermesToolsSkillsMemoryFeature()),
    rec(createHermesToolsDelegationFeature()),
    rec(createHermesToolsKanbanFeature()),
    rec(createHermesToolsTerminalFeature()),
    rec(createHermesToolsDesktopFeature()),
    rec(createHermesToolsA2aFeature()),
    rec(createHermesSkillsIndexFeature()),
    rec(createHermesSkillsAuthoringFeature()),
    rec(createHermesSkillsHubFeature()),
    rec(createHermesSkillsCuratorFeature()),
    rec(createHermesCronStoreFeature()),
    rec(createHermesCronEngineFeature()),
    rec(createHermesDelegationFeature()),
    rec(createHermesKanbanFeature()),
    rec(createHermesBlueprintsFeature()),
    rec(createHermesManagedWorkersFeature()),
    rec(createHermesGatewayCoreFeature()),
    rec(createHermesGatewayPipelineFeature()),
    rec(createHermesApiServerFeature()),
    rec(createHermesWebhooksFeature()),
    rec(createHermesHostedRoomsFeature()),
    rec(createHermesPlatformsFeature()),
    rec(createHermesVoicePipelineFeature()),
    rec(createHermesRelayBotsFeature()),
    rec(createHermesImageGenFeature()),
    rec(createHermesVideoGenFeature()),
    rec(createHermesWebSearchFeature()),
    rec(createHermesBrowserCloudFeature()),
    rec(createHermesBrowserSupervisorFeature()),
    rec(createHermesTerminalBackendsFeature()),
    rec(createHermesExecuteCodeFeature()),
    rec(createHermesComputerUseFeature()),
    rec(createHermesSpeechFeature()),
    rec(createHermesMcpClientFeature()),
    rec(createHermesVisionAnalyzeFeature()),
    rec(createHermesVideoAnalyzeFeature()),
    rec(createHermesTuiGatewayFeature()),
    rec(createHermesWebDashboardFeature()),
    rec(createHermesDesktopBridgeFeature()),
    rec(createHermesAcpFeature()),
    rec(createHermesBackupFeature()),
    rec(createHermesStartupUpdateFeature()),
    rec(createHermesSandboxGuardsFeature()),
  ]
}

export function createRegistry(): MicroFeatureRegistry {
  return new MicroFeatureRegistry(allMicroFeatures())
}

export const server: V1Plugin = async (input: V1PluginInput, options?: Record<string, unknown>) => {
  const durable = await loadDurableConfig({ cwd: input.directory }).catch(() => ({}))
  const durableOpencode = (durable as Record<string, unknown>)["opencode"]
  const durableOptions = durableOpencode && typeof durableOpencode === "object" && !Array.isArray(durableOpencode)
    ? (durableOpencode as Record<string, unknown>)
    : {}
  const merged = mergePortConfig({ options: { ...durableOptions, ...(options ?? {}) }, durable })
  // DataDir move wiring: copy-migrate the legacy tree into the resolved
  // OpenCode data dir before composing. Trio-env setups resolve to the
  // legacy dir itself (noop, zero change); a failed or lock-held migration
  // falls back to the legacy dir with a loud log line, never a throw.
  const agentDirForMigration = canonicalAgentDir(process.env)
  let effectiveDataDir: string
  try {
    effectiveDataDir = (
      await resolveEffectivePortDataDir({
        agentDir: agentDirForMigration,
        env: process.env,
        log: (msg) => {
          try {
            console.error(msg)
          } catch {
            // console unavailable: the fallback dataDir still applies
          }
        },
      })
    ).dataDir
  } catch {
    effectiveDataDir = resolvePortDataDir({ env: process.env, agentDir: agentDirForMigration })
  }
  // Real model-switcher for the fallback feature: registered in the shared
  // services map before composition (the event handler also looks it up per
  // event). Structural V1 client: session.update({path:{id}, body:{model}});
  // failures throw and are logged by the fallback handler, never fake-passed.
  const services = new Map<string, unknown>([
    [MODEL_SWITCHER_KEY, createHostModelSwitcher(input.client)],
  ])
  const deps: ComposerDeps = {
    client: input.client,
    directory: input.directory,
    worktree: input.worktree,
    options: merged.options,
    durableConfig: merged.durable,
    dataDir: effectiveDataDir,
    env: process.env,
    services,
  }
  const registry = createRegistry()
  const composed = await composeFeatures(registry, deps)
  for (const f of composed.failures) {
    // fail-soft per microlith: one broken feature never blocks plugin load
    void f
  }
  return composed.hooks
}

// V2 dual export (PLAN D3 + deep/17 §2.1): default = {id, setup, server}.
// Plugin.define is identity (plugin.js:1-3), so a plain object with setup is
// exactly what define() returns; V2 hosts (2.5.1) call setup, V1 hosts call
// server. setup registers tools/agents/commands via V2 editors (v2-adapter).
import { createV2PluginDef, type V2Context, type V2PluginDef } from "./kernel/v2-adapter.ts"

export function createV2PluginDefForHost(): V2PluginDef {
  return createV2PluginDef({ id: PLUGIN_ID, registry: createRegistry() })
}

export const setup = async (ctx: V2Context): Promise<() => Promise<void>> => {
  // V2 model-switcher (guarded): the fallback event slot stays V1-only in the
  // v2-adapter, so wire the switcher as the fallback feature's deps port,
  // which the handler consults when no services["model-switcher"] is present.
  // The factory only captures ctx.session; a host without a session model port
  // fails per-switch with a logged error instead of breaking setup.
  let switcher: SwitchModelPort | undefined
  try {
    switcher = createV2ModelSwitcher(ctx.session)
  } catch {
    switcher = undefined
  }
  const rec = (f: unknown): MicroFeature => f as MicroFeature
  const features = allMicroFeatures().map((f) =>
    f.name === "fallback" && switcher ? rec(createFallbackFeature({ switchModel: switcher })) : f,
  )
  return createV2PluginDef({ id: PLUGIN_ID, registry: new MicroFeatureRegistry(features) }).setup(ctx)
}

export default { id: PLUGIN_ID, setup, server }
