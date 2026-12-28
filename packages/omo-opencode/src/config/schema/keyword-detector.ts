// One definition for every harness: OmO Native reads the same omo.jsonc key (#14389).
import {
  OmoKeywordDetectorSettingsSchema,
  unwrapLazySchema,
  type KeywordType,
  type OmoKeywordDetectorSettings,
} from "@oh-my-opencode/omo-config-core"

export const KeywordDetectorConfigSchema = unwrapLazySchema(OmoKeywordDetectorSettingsSchema)
export type { KeywordType }
export type KeywordDetectorConfig = OmoKeywordDetectorSettings
