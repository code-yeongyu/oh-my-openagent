import { createRequire } from "node:module"
import type * as Eager from "./eager"
import { createLazySchema, unwrapLazySchema } from "./lazy-schema"

export type * from "./agent"
export type * from "./category"
export type * from "./config"
export type * from "./fallback-models"
export type * from "./format-on-mutation"
export type * from "./git-master"
export type * from "./harness"
export type * from "./keyword-detector"
export type * from "./github-cli-reminder"
export type * from "./evidence"
export type * from "./legacy-category-names"
export type * from "./legacy-harness-names"
export type * from "./memory"
export type * from "./model-catalog"
export type * from "./model-pad"
export type * from "./model-profile"
export type * from "./model-ref"
export type * from "./provenance"
export type * from "./session-wake"
export type * from "./operator-alerts"
export type * from "./side-panel"
export type * from "./task"
export type * from "./team"
export type * from "./telemetry"
export type * from "./device-service"
export type * from "./computer"
export { unwrapLazySchema }

let cachedEager: typeof Eager | undefined
function loadEager(): typeof Eager {
  if (cachedEager === undefined) {
    cachedEager = (
      typeof require === "function" ? require("./eager") : createRequire(import.meta.url)("./eager")
    ) as typeof Eager
  }
  return cachedEager
}

export const GIT_MASTER_HARNESS_SUPPORT: typeof Eager.GIT_MASTER_HARNESS_SUPPORT = {
  "git_master.commit_footer": ["native"],
  "git_master.include_co_authored_by": ["native"],
  "git_master.git_env_prefix": ["native"],
} as unknown as typeof Eager.GIT_MASTER_HARNESS_SUPPORT
export const HARNESS_IDS: typeof Eager.HARNESS_IDS = ["codex", "opencode", "omo"] as unknown as typeof Eager.HARNESS_IDS
export const IsolationBackendKindSchema: typeof Eager.IsolationBackendKindSchema = createLazySchema(
  () => loadEager().IsolationBackendKindSchema,
)
export const isolationDefaults: typeof Eager.isolationDefaults = createLazySchema(() => loadEager().isolationDefaults)
export const OMO_CONFIG_HARNESS_IDS: typeof Eager.OMO_CONFIG_HARNESS_IDS = [
  "opencode",
  "native",
  "codex",
] as unknown as typeof Eager.OMO_CONFIG_HARNESS_IDS
export const OMO_CONFIG_LEGACY_HARNESS_ALIASES: typeof Eager.OMO_CONFIG_LEGACY_HARNESS_ALIASES = {
  senpi: "native",
} as unknown as typeof Eager.OMO_CONFIG_LEGACY_HARNESS_ALIASES
export const OMO_CONFIG_LEGACY_HARNESS_IDS: typeof Eager.OMO_CONFIG_LEGACY_HARNESS_IDS = [
  "senpi",
] as unknown as typeof Eager.OMO_CONFIG_LEGACY_HARNESS_IDS
export const OmoAgentDefSchema: typeof Eager.OmoAgentDefSchema = createLazySchema(() => loadEager().OmoAgentDefSchema)
export const OmoCategoryConfigSchema: typeof Eager.OmoCategoryConfigSchema = createLazySchema(
  () => loadEager().OmoCategoryConfigSchema,
)
export const OmoConfigLayerSchema: typeof Eager.OmoConfigLayerSchema = createLazySchema(
  () => loadEager().OmoConfigLayerSchema,
)
export const OmoConfigProfileSchema: typeof Eager.OmoConfigProfileSchema = createLazySchema(
  () => loadEager().OmoConfigProfileSchema,
)
export const OmoConfigSchema: typeof Eager.OmoConfigSchema = createLazySchema(() => loadEager().OmoConfigSchema)
export const OmoGitMasterSettingsLayerSchema: typeof Eager.OmoGitMasterSettingsLayerSchema = createLazySchema(
  () => loadEager().OmoGitMasterSettingsLayerSchema,
)
export const OmoGitMasterSettingsSchema: typeof Eager.OmoGitMasterSettingsSchema = createLazySchema(
  () => loadEager().OmoGitMasterSettingsSchema,
)
export const OmoKeywordDetectorSettingsSchema: typeof Eager.OmoKeywordDetectorSettingsSchema = createLazySchema(
  () => loadEager().OmoKeywordDetectorSettingsSchema,
)
export const OmoMemoryRecallSchema: typeof Eager.OmoMemoryRecallSchema = createLazySchema(
  () => loadEager().OmoMemoryRecallSchema,
)
export const OmoMemorySettingsSchema: typeof Eager.OmoMemorySettingsSchema = createLazySchema(
  () => loadEager().OmoMemorySettingsSchema,
)
export const OmoReasoningSchema: typeof Eager.OmoReasoningSchema = createLazySchema(
  () => loadEager().OmoReasoningSchema,
)
export const OmoSidePanelSettingsSchema: typeof Eager.OmoSidePanelSettingsSchema = createLazySchema(
  () => loadEager().OmoSidePanelSettingsSchema,
)
export const OmoTaskSettingsSchema: typeof Eager.OmoTaskSettingsSchema = createLazySchema(
  () => loadEager().OmoTaskSettingsSchema,
)
export const OmoTypedHarnessConfigSchema: typeof Eager.OmoTypedHarnessConfigSchema = createLazySchema(
  () => loadEager().OmoTypedHarnessConfigSchema,
)
export const canonicalCategoryName: typeof Eager.canonicalCategoryName = ((
  ...args: Parameters<typeof Eager.canonicalCategoryName>
) =>
  (
    loadEager().canonicalCategoryName as (
      ...a: Parameters<typeof Eager.canonicalCategoryName>
    ) => ReturnType<typeof Eager.canonicalCategoryName>
  )(...args)) as typeof Eager.canonicalCategoryName
export const canonicalHarnessName: typeof Eager.canonicalHarnessName = ((
  ...args: Parameters<typeof Eager.canonicalHarnessName>
) =>
  (
    loadEager().canonicalHarnessName as (
      ...a: Parameters<typeof Eager.canonicalHarnessName>
    ) => ReturnType<typeof Eager.canonicalHarnessName>
  )(...args)) as typeof Eager.canonicalHarnessName
export const canonicalizeLegacyCategoryNames: typeof Eager.canonicalizeLegacyCategoryNames = ((
  ...args: Parameters<typeof Eager.canonicalizeLegacyCategoryNames>
) =>
  (
    loadEager().canonicalizeLegacyCategoryNames as (
      ...a: Parameters<typeof Eager.canonicalizeLegacyCategoryNames>
    ) => ReturnType<typeof Eager.canonicalizeLegacyCategoryNames>
  )(...args)) as typeof Eager.canonicalizeLegacyCategoryNames
export const canonicalizeLegacyHarnessBlocks: typeof Eager.canonicalizeLegacyHarnessBlocks = ((
  ...args: Parameters<typeof Eager.canonicalizeLegacyHarnessBlocks>
) =>
  (
    loadEager().canonicalizeLegacyHarnessBlocks as (
      ...a: Parameters<typeof Eager.canonicalizeLegacyHarnessBlocks>
    ) => ReturnType<typeof Eager.canonicalizeLegacyHarnessBlocks>
  )(...args)) as typeof Eager.canonicalizeLegacyHarnessBlocks
export const harnessBlockKey: typeof Eager.harnessBlockKey = (harness) =>
  `[${harness}]` as ReturnType<typeof Eager.harnessBlockKey>
export const hasLegacyCategoryNames: typeof Eager.hasLegacyCategoryNames = ((
  ...args: Parameters<typeof Eager.hasLegacyCategoryNames>
) =>
  (
    loadEager().hasLegacyCategoryNames as (
      ...a: Parameters<typeof Eager.hasLegacyCategoryNames>
    ) => ReturnType<typeof Eager.hasLegacyCategoryNames>
  )(...args)) as typeof Eager.hasLegacyCategoryNames
export const hasLegacyHarnessBlocks: typeof Eager.hasLegacyHarnessBlocks = ((
  ...args: Parameters<typeof Eager.hasLegacyHarnessBlocks>
) =>
  (
    loadEager().hasLegacyHarnessBlocks as (
      ...a: Parameters<typeof Eager.hasLegacyHarnessBlocks>
    ) => ReturnType<typeof Eager.hasLegacyHarnessBlocks>
  )(...args)) as typeof Eager.hasLegacyHarnessBlocks
export const isGithubCliReminderEnabled: typeof Eager.isGithubCliReminderEnabled = ((
  ...args: Parameters<typeof Eager.isGithubCliReminderEnabled>
) =>
  (
    loadEager().isGithubCliReminderEnabled as (
      ...a: Parameters<typeof Eager.isGithubCliReminderEnabled>
    ) => ReturnType<typeof Eager.isGithubCliReminderEnabled>
  )(...args)) as typeof Eager.isGithubCliReminderEnabled
export const isOmoDeviceServiceEnabled: typeof Eager.isOmoDeviceServiceEnabled = ((
  ...args: Parameters<typeof Eager.isOmoDeviceServiceEnabled>
) =>
  (
    loadEager().isOmoDeviceServiceEnabled as (
      ...a: Parameters<typeof Eager.isOmoDeviceServiceEnabled>
    ) => ReturnType<typeof Eager.isOmoDeviceServiceEnabled>
  )(...args)) as typeof Eager.isOmoDeviceServiceEnabled
export const isOmoTelemetryEnabled: typeof Eager.isOmoTelemetryEnabled = ((
  ...args: Parameters<typeof Eager.isOmoTelemetryEnabled>
) =>
  (
    loadEager().isOmoTelemetryEnabled as (
      ...a: Parameters<typeof Eager.isOmoTelemetryEnabled>
    ) => ReturnType<typeof Eager.isOmoTelemetryEnabled>
  )(...args)) as typeof Eager.isOmoTelemetryEnabled
export const normalizeLegacyModelEntry: typeof Eager.normalizeLegacyModelEntry = ((
  ...args: Parameters<typeof Eager.normalizeLegacyModelEntry>
) =>
  (
    loadEager().normalizeLegacyModelEntry as (
      ...a: Parameters<typeof Eager.normalizeLegacyModelEntry>
    ) => ReturnType<typeof Eager.normalizeLegacyModelEntry>
  )(...args)) as typeof Eager.normalizeLegacyModelEntry
export const normalizeLegacyModelFields: typeof Eager.normalizeLegacyModelFields = ((
  ...args: Parameters<typeof Eager.normalizeLegacyModelFields>
) =>
  (
    loadEager().normalizeLegacyModelFields as (
      ...a: Parameters<typeof Eager.normalizeLegacyModelFields>
    ) => ReturnType<typeof Eager.normalizeLegacyModelFields>
  )(...args)) as typeof Eager.normalizeLegacyModelFields
export const resolveErrorStreakSettings: typeof Eager.resolveErrorStreakSettings = ((
  ...args: Parameters<typeof Eager.resolveErrorStreakSettings>
) =>
  (
    loadEager().resolveErrorStreakSettings as (
      ...a: Parameters<typeof Eager.resolveErrorStreakSettings>
    ) => ReturnType<typeof Eager.resolveErrorStreakSettings>
  )(...args)) as typeof Eager.resolveErrorStreakSettings
export const resolveEvidenceRetentionDays: typeof Eager.resolveEvidenceRetentionDays = ((
  ...args: Parameters<typeof Eager.resolveEvidenceRetentionDays>
) =>
  (
    loadEager().resolveEvidenceRetentionDays as (
      ...a: Parameters<typeof Eager.resolveEvidenceRetentionDays>
    ) => ReturnType<typeof Eager.resolveEvidenceRetentionDays>
  )(...args)) as typeof Eager.resolveEvidenceRetentionDays
export const resolveOmoGitMasterSettings: typeof Eager.resolveOmoGitMasterSettings = ((
  ...args: Parameters<typeof Eager.resolveOmoGitMasterSettings>
) =>
  (
    loadEager().resolveOmoGitMasterSettings as (
      ...a: Parameters<typeof Eager.resolveOmoGitMasterSettings>
    ) => ReturnType<typeof Eager.resolveOmoGitMasterSettings>
  )(...args)) as typeof Eager.resolveOmoGitMasterSettings
export const resolveOmoSidePanelSettings: typeof Eager.resolveOmoSidePanelSettings = ((
  ...args: Parameters<typeof Eager.resolveOmoSidePanelSettings>
) =>
  (
    loadEager().resolveOmoSidePanelSettings as (
      ...a: Parameters<typeof Eager.resolveOmoSidePanelSettings>
    ) => ReturnType<typeof Eager.resolveOmoSidePanelSettings>
  )(...args)) as typeof Eager.resolveOmoSidePanelSettings
export const resolveOmoTaskSettings: typeof Eager.resolveOmoTaskSettings = ((
  ...args: Parameters<typeof Eager.resolveOmoTaskSettings>
) =>
  (
    loadEager().resolveOmoTaskSettings as (
      ...a: Parameters<typeof Eager.resolveOmoTaskSettings>
    ) => ReturnType<typeof Eager.resolveOmoTaskSettings>
  )(...args)) as typeof Eager.resolveOmoTaskSettings
export const resolveSessionWakeSettings: typeof Eager.resolveSessionWakeSettings = ((
  ...args: Parameters<typeof Eager.resolveSessionWakeSettings>
) =>
  (
    loadEager().resolveSessionWakeSettings as (
      ...a: Parameters<typeof Eager.resolveSessionWakeSettings>
    ) => ReturnType<typeof Eager.resolveSessionWakeSettings>
  )(...args)) as typeof Eager.resolveSessionWakeSettings
