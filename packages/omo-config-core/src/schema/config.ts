import * as z from "zod"

import { OmoAgentsConfigSchema } from "./agent"
import { OmoCategoriesConfigSchema } from "./category"
import { OmoComputerSettingsLayerSchema, OmoComputerSettingsSchema } from "./computer"
import { OmoGitMasterSettingsLayerSchema, OmoGitMasterSettingsSchema } from "./git-master"
import { OmoKeywordDetectorSettingsSchema } from "./keyword-detector"
import { OmoGithubCliReminderSettingsSchema } from "./github-cli-reminder"
import { OmoEvidenceSettingsSchema } from "./evidence"
import { OmoHarnessIdSchema, type OmoHarnessId } from "./harness"
import { OmoMemorySettingsLayerSchema, OmoMemorySettingsSchema } from "./memory"
import { OmoModelCatalogLayerSchema, OmoModelCatalogSchema } from "./model-catalog"
import { OmoModelPadSchema } from "./model-pad"
import { OmoModelProfilesLayerSchema, OmoModelProfilesSchema } from "./model-profile"
import { OmoSidePanelSettingsLayerSchema, OmoSidePanelSettingsSchema } from "./side-panel"
import { OmoTaskSettingsLayerSchema, OmoTaskSettingsSchema } from "./task"
import { OmoTeamsConfigLayerSchema, OmoTeamsConfigSchema } from "./team"
import { OmoTelemetrySettingsLayerSchema, OmoTelemetrySettingsSchema } from "./telemetry"
import { OmoDeviceServiceSettingsLayerSchema, OmoDeviceServiceSettingsSchema } from "./device-service"
import { OmoFormatOnMutationLayerSchema, OmoFormatOnMutationSchema } from "./format-on-mutation"
import { OmoProvenanceSettingsSchema } from "./provenance"
import { OmoSessionWakeSettingsSchema } from "./session-wake"
import { OmoOperatorAlertsSettingsSchema } from "./operator-alerts"

export type { OmoHarnessId }
export { OmoHarnessIdSchema }

export const OmoOpenCodeHarnessConfigSchema = z.record(z.string(), z.unknown())

/**
 * Canonical skill denylist. Names listed here are absent from the run on every harness that
 * loads the skill; layers (user, project, `[harness]`, profile) are unioned, never replaced.
 */
export const OmoDisabledSkillsSchema = z.array(z.string())

/**
 * The only skills a run lists, whatever omo or another extension contributes (#15613). Every layer that sets it
 * narrows the list (their intersection); `disabled_skills` still removes names from it.
 */
const OmoEnabledSkillsSchema = z.array(z.string())

/**
 * Models no category, agent, model profile or task pin may run. An entry is `provider/model` or a
 * bare model id (any provider), `*` matches any run of characters, case-insensitively. Like
 * `disabled_skills`, every layer's list is unioned (`collectExcludedModels`).
 */
export const OmoExcludedModelsSchema = z.array(z.string())

export const OmoTypedHarnessConfigSchema = z
  .object({
    provenance: OmoProvenanceSettingsSchema.optional(),
    session_wake: OmoSessionWakeSettingsSchema.optional(),
    operator_alerts: OmoOperatorAlertsSettingsSchema.optional(),
    formatOnMutation: OmoFormatOnMutationLayerSchema.optional(),
    categories: OmoCategoriesConfigSchema.optional(),
    agents: OmoAgentsConfigSchema.optional(),
    git_master: OmoGitMasterSettingsLayerSchema.optional(),
    task: OmoTaskSettingsLayerSchema.optional(),
    teams: OmoTeamsConfigLayerSchema.optional(),
    models: OmoModelCatalogLayerSchema.optional(),
    model_profiles: OmoModelProfilesLayerSchema.optional(),
    model_profile: z.string().optional(),
    model_pad: OmoModelPadSchema.optional(),
    memory: OmoMemorySettingsLayerSchema.optional(),
    telemetry: OmoTelemetrySettingsLayerSchema.optional(),
    device_service: OmoDeviceServiceSettingsLayerSchema.optional(),
    side_panel: OmoSidePanelSettingsLayerSchema.optional(),
    computer: OmoComputerSettingsLayerSchema.optional(),
    disabled_skills: OmoDisabledSkillsSchema.optional(),
    enabled_skills: OmoEnabledSkillsSchema.optional(),
    keyword_detector: OmoKeywordDetectorSettingsSchema.optional(),
    github_cli_reminder: OmoGithubCliReminderSettingsSchema.optional(),
    evidence: OmoEvidenceSettingsSchema.optional(),
    exclude_models: OmoExcludedModelsSchema.optional(),
  })
  .strict()

export const OmoConfigProfileSchema = z
  .object({
    provenance: OmoProvenanceSettingsSchema.optional(),
    session_wake: OmoSessionWakeSettingsSchema.optional(),
    operator_alerts: OmoOperatorAlertsSettingsSchema.optional(),
    formatOnMutation: OmoFormatOnMutationLayerSchema.optional(),
    categories: OmoCategoriesConfigSchema.optional(),
    agents: OmoAgentsConfigSchema.optional(),
    git_master: OmoGitMasterSettingsLayerSchema.optional(),
    task: OmoTaskSettingsLayerSchema.optional(),
    teams: OmoTeamsConfigLayerSchema.optional(),
    models: OmoModelCatalogLayerSchema.optional(),
    model_profiles: OmoModelProfilesLayerSchema.optional(),
    model_profile: z.string().optional(),
    model_pad: OmoModelPadSchema.optional(),
    memory: OmoMemorySettingsLayerSchema.optional(),
    telemetry: OmoTelemetrySettingsLayerSchema.optional(),
    device_service: OmoDeviceServiceSettingsLayerSchema.optional(),
    side_panel: OmoSidePanelSettingsLayerSchema.optional(),
    computer: OmoComputerSettingsLayerSchema.optional(),
    disabled_skills: OmoDisabledSkillsSchema.optional(),
    enabled_skills: OmoEnabledSkillsSchema.optional(),
    keyword_detector: OmoKeywordDetectorSettingsSchema.optional(),
    github_cli_reminder: OmoGithubCliReminderSettingsSchema.optional(),
    evidence: OmoEvidenceSettingsSchema.optional(),
    exclude_models: OmoExcludedModelsSchema.optional(),
    "[opencode]": OmoOpenCodeHarnessConfigSchema.optional(),
    "[native]": OmoTypedHarnessConfigSchema.optional(),
    "[senpi]": OmoTypedHarnessConfigSchema.optional(),
    "[codex]": OmoTypedHarnessConfigSchema.optional(),
  })
  .strict()

export const OmoConfigSchema = z
  .object({
    provenance: OmoProvenanceSettingsSchema.optional(),
    session_wake: OmoSessionWakeSettingsSchema.optional(),
    operator_alerts: OmoOperatorAlertsSettingsSchema.optional(),
    formatOnMutation: OmoFormatOnMutationSchema.optional(),
    $schema: z.string().optional(),
    categories: OmoCategoriesConfigSchema.optional(),
    agents: OmoAgentsConfigSchema.optional(),
    git_master: OmoGitMasterSettingsSchema.optional(),
    task: OmoTaskSettingsSchema.optional(),
    teams: OmoTeamsConfigSchema.optional(),
    models: OmoModelCatalogSchema.optional(),
    model_profiles: OmoModelProfilesSchema.optional(),
    model_profile: z.string().optional(),
    model_pad: OmoModelPadSchema.optional(),
    memory: OmoMemorySettingsSchema.optional(),
    telemetry: OmoTelemetrySettingsSchema.optional(),
    device_service: OmoDeviceServiceSettingsSchema.optional(),
    side_panel: OmoSidePanelSettingsSchema.optional(),
    computer: OmoComputerSettingsSchema.optional(),
    disabled_skills: OmoDisabledSkillsSchema.optional(),
    enabled_skills: OmoEnabledSkillsSchema.optional(),
    keyword_detector: OmoKeywordDetectorSettingsSchema.optional(),
    github_cli_reminder: OmoGithubCliReminderSettingsSchema.optional(),
    evidence: OmoEvidenceSettingsSchema.optional(),
    exclude_models: OmoExcludedModelsSchema.optional(),
    "[opencode]": OmoOpenCodeHarnessConfigSchema.optional(),
    "[native]": OmoTypedHarnessConfigSchema.optional(),
    "[senpi]": OmoTypedHarnessConfigSchema.optional(),
    "[codex]": OmoTypedHarnessConfigSchema.optional(),
    profiles: z.record(z.string(), OmoConfigProfileSchema).default({}),
    _migrations: z.array(z.string()).optional(),
    legacy_migrations: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

export const OmoConfigLayerSchema = z
  .object({
    provenance: OmoProvenanceSettingsSchema.optional(),
    session_wake: OmoSessionWakeSettingsSchema.optional(),
    operator_alerts: OmoOperatorAlertsSettingsSchema.optional(),
    formatOnMutation: OmoFormatOnMutationLayerSchema.optional(),
    $schema: z.string().optional(),
    categories: OmoCategoriesConfigSchema.optional(),
    agents: OmoAgentsConfigSchema.optional(),
    git_master: OmoGitMasterSettingsLayerSchema.optional(),
    task: OmoTaskSettingsLayerSchema.optional(),
    teams: OmoTeamsConfigLayerSchema.optional(),
    models: OmoModelCatalogLayerSchema.optional(),
    model_profiles: OmoModelProfilesLayerSchema.optional(),
    model_profile: z.string().optional(),
    model_pad: OmoModelPadSchema.optional(),
    memory: OmoMemorySettingsLayerSchema.optional(),
    telemetry: OmoTelemetrySettingsLayerSchema.optional(),
    device_service: OmoDeviceServiceSettingsLayerSchema.optional(),
    side_panel: OmoSidePanelSettingsLayerSchema.optional(),
    computer: OmoComputerSettingsLayerSchema.optional(),
    disabled_skills: OmoDisabledSkillsSchema.optional(),
    enabled_skills: OmoEnabledSkillsSchema.optional(),
    keyword_detector: OmoKeywordDetectorSettingsSchema.optional(),
    github_cli_reminder: OmoGithubCliReminderSettingsSchema.optional(),
    evidence: OmoEvidenceSettingsSchema.optional(),
    exclude_models: OmoExcludedModelsSchema.optional(),
    "[opencode]": OmoOpenCodeHarnessConfigSchema.optional(),
    "[native]": OmoTypedHarnessConfigSchema.optional(),
    "[senpi]": OmoTypedHarnessConfigSchema.optional(),
    "[codex]": OmoTypedHarnessConfigSchema.optional(),
    profiles: z.record(z.string(), OmoConfigProfileSchema).optional(),
    _migrations: z.array(z.string()).optional(),
    legacy_migrations: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

type OmoParsedConfig = z.infer<typeof OmoConfigSchema>

export type OmoConfig = Omit<OmoParsedConfig, "profiles" | "formatOnMutation"> & {
  readonly profiles?: OmoParsedConfig["profiles"]
  readonly formatOnMutation?: OmoParsedConfig["formatOnMutation"]
}
