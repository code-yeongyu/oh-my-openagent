import {
  OmoKeywordDetectorSettingsSchema,
  unwrapLazySchema,
  type OmoKeywordDetectorSettings,
} from "@oh-my-opencode/omo-config-core"

export const KeywordDetectorConfigSchema = unwrapLazySchema(OmoKeywordDetectorSettingsSchema)
export type KeywordDetectorConfig = OmoKeywordDetectorSettings
