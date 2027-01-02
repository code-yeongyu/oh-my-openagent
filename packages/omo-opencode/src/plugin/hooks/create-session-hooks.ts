import type { OhMyOpenCodeConfig, HookName } from "../../config"
import type { BackgroundManager } from "../../features/background-agent"
import type { ModelFallbackControllerAccessor } from "../../hooks/model-fallback"
import type { ModelCacheState } from "../../plugin-state"
import type { PluginContext } from "../types"

import {
  createSessionNotification,
  createThinkModeHook,
  createModelFallbackHook,
  createAnthropicContextWindowLimitRecoveryHook,
  createAutoUpdateCheckerHook,
  createAstGrepSgProvisionHook,
  createAgentUsageReminderHook,
  createNonInteractiveEnvHook,
  createInteractiveBashSessionHook,
  createEditErrorRecoveryHook,
  createDelegateTaskRetryHook,
  createTaskResumeInfoHook,
  createUlwExecuteHook,
  createPrometheusMdOnlyHook,
  createSisyphusJuniorNotepadHook,
  createNoSisyphusGptHook,
  createNoHephaestusNonGptHook,
  createHephaestusAgentsMdInjectorHook,
  createQuestionLabelTruncatorHook,
  createPreemptiveCompactionHook,
  createRuntimeFallbackHook,
  createLegacyPluginToastHook,
  createNativeEditionNudgeHook,
} from "../../hooks"
import { createGoalHook } from "../../hooks/goal"
import {
  detectExternalNotificationPlugin,
  getNotificationConflictWarning,
  getOpenCodeVersion,
  isOpenCodeVersionAtLeast,
  log,
  OPENCODE_NATIVE_AGENTS_INJECTION_VERSION,
} from "../../shared"
import { safeCreateHook } from "../../shared/safe-create-hook"
import { sessionExists } from "../../tools"
import { isTmuxIntegrationEnabled } from "../../create-runtime-tmux-config"
import { createModelFallbackTitleUpdater } from "./model-fallback-title-updater"

export function resolveSessionNotificationConfig(
  pluginConfig: OhMyOpenCodeConfig,
): Parameters<typeof createSessionNotification>[1] | undefined {
  const maxTrackedSessions = pluginConfig.notification?.max_tracked_sessions
  return maxTrackedSessions === undefined ? undefined : { maxTrackedSessions }
}

export type SessionHooks = {
  preemptiveCompaction: ReturnType<typeof createPreemptiveCompactionHook> | null
  sessionNotification: ReturnType<typeof createSessionNotification> | null
  thinkMode: ReturnType<typeof createThinkModeHook> | null
  modelFallback: ReturnType<typeof createModelFallbackHook> | null
  anthropicContextWindowLimitRecovery: ReturnType<typeof createAnthropicContextWindowLimitRecoveryHook> | null
  autoUpdateChecker: ReturnType<typeof createAutoUpdateCheckerHook> | null
  astGrepSgProvision: ReturnType<typeof createAstGrepSgProvisionHook> | null
  agentUsageReminder: ReturnType<typeof createAgentUsageReminderHook> | null
  nonInteractiveEnv: ReturnType<typeof createNonInteractiveEnvHook> | null
  interactiveBashSession: ReturnType<typeof createInteractiveBashSessionHook> | null
  goal: ReturnType<typeof createGoalHook> | null
  editErrorRecovery: ReturnType<typeof createEditErrorRecoveryHook> | null
  delegateTaskRetry: ReturnType<typeof createDelegateTaskRetryHook> | null
  ulwExecute: ReturnType<typeof createUlwExecuteHook> | null
  prometheusMdOnly: ReturnType<typeof createPrometheusMdOnlyHook> | null
  sisyphusJuniorNotepad: ReturnType<typeof createSisyphusJuniorNotepadHook> | null
  noSisyphusGpt: ReturnType<typeof createNoSisyphusGptHook> | null
  noHephaestusNonGpt: ReturnType<typeof createNoHephaestusNonGptHook> | null
  hephaestusAgentsMdInjector: ReturnType<typeof createHephaestusAgentsMdInjectorHook> | null
  questionLabelTruncator: ReturnType<typeof createQuestionLabelTruncatorHook> | null
  taskResumeInfo: ReturnType<typeof createTaskResumeInfoHook> | null
  runtimeFallback: ReturnType<typeof createRuntimeFallbackHook> | null
  legacyPluginToast: ReturnType<typeof createLegacyPluginToastHook> | null
  nativeEditionNudge: ReturnType<typeof createNativeEditionNudgeHook> | null
}

export function createSessionHooks(args: {
  ctx: PluginContext
  pluginConfig: OhMyOpenCodeConfig
  modelCacheState: ModelCacheState
  backgroundManager: BackgroundManager
  modelFallbackControllerAccessor?: ModelFallbackControllerAccessor
  isHookEnabled: (hookName: HookName) => boolean
  safeHookEnabled: boolean
  /** Test seam for observing the config passed to the notification factory. */
  deps?: {
    createSessionNotification?: (
      ctx: Parameters<typeof createSessionNotification>[0],
      config?: Parameters<typeof createSessionNotification>[1],
    ) => ReturnType<typeof createSessionNotification>
  }
}): SessionHooks {
  const {
    ctx,
    pluginConfig,
    modelCacheState,
    backgroundManager,
    modelFallbackControllerAccessor,
    isHookEnabled,
    safeHookEnabled,
    deps,
  } = args
  const createNotification = deps?.createSessionNotification ?? createSessionNotification
  const safeHook = <T>(hookName: HookName, factory: () => T): T | null =>
    safeCreateHook(hookName, factory, { enabled: safeHookEnabled })

  const preemptiveCompaction =
    isHookEnabled("preemptive-compaction") && pluginConfig.experimental?.preemptive_compaction
      ? safeHook("preemptive-compaction", () => createPreemptiveCompactionHook(ctx, pluginConfig, modelCacheState))
      : null

  let sessionNotification: ReturnType<typeof createSessionNotification> | null = null
  if (isHookEnabled("session-notification")) {
    const forceEnable = pluginConfig.notification?.force_enable ?? false
    const externalNotifier = detectExternalNotificationPlugin(ctx.directory)
    if (externalNotifier.detected && externalNotifier.pluginName && !forceEnable) {
      log(getNotificationConflictWarning(externalNotifier.pluginName))
    } else {
      sessionNotification = safeHook("session-notification", () =>
        createNotification(ctx, resolveSessionNotificationConfig(pluginConfig)),
      )
    }
  }

  const thinkMode = isHookEnabled("think-mode") ? safeHook("think-mode", () => createThinkModeHook()) : null

  const enableFallbackTitle = pluginConfig.experimental?.model_fallback_title ?? false
  const updateFallbackTitle = enableFallbackTitle ? createModelFallbackTitleUpdater(ctx) : undefined

  const isModelFallbackConfigEnabled = pluginConfig.model_fallback ?? false
  const modelFallback =
    isModelFallbackConfigEnabled && isHookEnabled("model-fallback")
      ? safeHook("model-fallback", () =>
          createModelFallbackHook({
            toast: async ({ title, message, variant, duration }) => {
              await ctx.client.tui
                .showToast({
                  body: {
                    title,
                    message,
                    variant: variant ?? "warning",
                    duration: duration ?? 5000,
                  },
                })
                .catch(() => {})
            },
            onApplied: enableFallbackTitle ? updateFallbackTitle : undefined,
            controllerAccessor: modelFallbackControllerAccessor,
          }),
        )
      : null

  const anthropicContextWindowLimitRecovery = isHookEnabled("anthropic-context-window-limit-recovery")
    ? safeHook("anthropic-context-window-limit-recovery", () =>
        createAnthropicContextWindowLimitRecoveryHook(ctx, { experimental: pluginConfig.experimental, pluginConfig }),
      )
    : null

  const autoUpdateChecker = isHookEnabled("auto-update-checker")
    ? safeHook("auto-update-checker", () =>
        createAutoUpdateCheckerHook(ctx, {
          showStartupToast: isHookEnabled("startup-toast"),
          isSisyphusEnabled: pluginConfig.sisyphus_agent?.disabled !== true,
          autoUpdate: pluginConfig.auto_update ?? true,
          modelCapabilities: pluginConfig.model_capabilities,
        }),
      )
    : null

  const astGrepSgProvision = isHookEnabled("ast-grep-sg-provision")
    ? safeHook("ast-grep-sg-provision", () => createAstGrepSgProvisionHook())
    : null

  const agentUsageReminder = isHookEnabled("agent-usage-reminder")
    ? safeHook("agent-usage-reminder", () => createAgentUsageReminderHook(ctx))
    : null

  const nonInteractiveEnv = isHookEnabled("non-interactive-env")
    ? safeHook("non-interactive-env", () => createNonInteractiveEnvHook(ctx))
    : null

  const interactiveBashSession =
    isHookEnabled("interactive-bash-session") && isTmuxIntegrationEnabled(pluginConfig)
      ? safeHook("interactive-bash-session", () => createInteractiveBashSessionHook(ctx))
      : null

  const goal =
    isHookEnabled("goal") && pluginConfig.goal?.enabled
      ? safeHook("goal", () =>
          createGoalHook(ctx, {
            projectDir: ctx.directory,
            autoStart: pluginConfig.goal?.auto_start ?? false,
            ultrawork: pluginConfig.default_mode?.ultrawork ?? false,
            getSessionExists: async (sessionId) => await sessionExists(sessionId),
          }),
        )
      : null

  const editErrorRecovery = isHookEnabled("edit-error-recovery")
    ? safeHook("edit-error-recovery", () => createEditErrorRecoveryHook(ctx))
    : null

  const delegateTaskRetry = isHookEnabled("delegate-task-retry")
    ? safeHook("delegate-task-retry", () => createDelegateTaskRetryHook(ctx))
    : null

  const ulwExecute = isHookEnabled("ulw-execute") ? safeHook("ulw-execute", () => createUlwExecuteHook(ctx)) : null

  const prometheusMdOnly = isHookEnabled("prometheus-md-only")
    ? safeHook("prometheus-md-only", () => createPrometheusMdOnlyHook(ctx))
    : null

  const sisyphusJuniorNotepad = isHookEnabled("sisyphus-junior-notepad")
    ? safeHook("sisyphus-junior-notepad", () => createSisyphusJuniorNotepadHook(ctx))
    : null

  const noSisyphusGpt = isHookEnabled("no-sisyphus-gpt")
    ? safeHook("no-sisyphus-gpt", () => createNoSisyphusGptHook(ctx))
    : null

  const noHephaestusNonGpt = isHookEnabled("no-hephaestus-non-gpt")
    ? safeHook("no-hephaestus-non-gpt", () =>
        createNoHephaestusNonGptHook(ctx, {
          allowNonGptModel: pluginConfig.agents?.hephaestus?.allow_non_gpt_model,
        }),
      )
    : null

  const hasNativeAgentsSupport =
    getOpenCodeVersion() !== null && isOpenCodeVersionAtLeast(OPENCODE_NATIVE_AGENTS_INJECTION_VERSION)
  const hephaestusAgentsMdInjector =
    isHookEnabled("hephaestus-agents-md-injector") && !hasNativeAgentsSupport
      ? safeHook("hephaestus-agents-md-injector", () => createHephaestusAgentsMdInjectorHook(ctx, modelCacheState))
      : null

  const questionLabelTruncator = isHookEnabled("question-label-truncator")
    ? safeHook("question-label-truncator", () => createQuestionLabelTruncatorHook())
    : null
  const taskResumeInfo = isHookEnabled("task-resume-info")
    ? safeHook("task-resume-info", () => createTaskResumeInfoHook())
    : null

  const runtimeFallbackConfig =
    typeof pluginConfig.runtime_fallback === "boolean"
      ? { enabled: pluginConfig.runtime_fallback }
      : pluginConfig.runtime_fallback

  const runtimeFallback = isHookEnabled("runtime-fallback")
    ? safeHook("runtime-fallback", () =>
        createRuntimeFallbackHook(ctx, {
          config: runtimeFallbackConfig,
          pluginConfig,
        }),
      )
    : null

  const legacyPluginToast = isHookEnabled("legacy-plugin-toast")
    ? safeHook("legacy-plugin-toast", () => createLegacyPluginToastHook(ctx))
    : null

  const nativeEditionNudge = isHookEnabled("native-edition-nudge")
    ? safeHook("native-edition-nudge", () => createNativeEditionNudgeHook(ctx))
    : null

  return {
    preemptiveCompaction,
    sessionNotification,
    thinkMode,
    modelFallback,
    anthropicContextWindowLimitRecovery,
    autoUpdateChecker,
    astGrepSgProvision,
    agentUsageReminder,
    nonInteractiveEnv,
    interactiveBashSession,
    goal,
    editErrorRecovery,
    delegateTaskRetry,
    ulwExecute,
    prometheusMdOnly,
    sisyphusJuniorNotepad,
    noSisyphusGpt,
    noHephaestusNonGpt,
    hephaestusAgentsMdInjector,
    questionLabelTruncator,
    taskResumeInfo,
    runtimeFallback,
    legacyPluginToast,
    nativeEditionNudge,
  }
}
