import { configureMigrationCategoryDefaults } from "@oh-my-opencode/utils/migration/agent-category"

import { DEFAULT_CATEGORIES } from "../tools/delegate-task/constants"

configureMigrationCategoryDefaults(DEFAULT_CATEGORIES)

export { AGENT_NAME_MAP, migrateAgentNames } from "@oh-my-opencode/utils/migration/agent-names"
export { migrateAgentConfigToCategory } from "@oh-my-opencode/utils/migration/agent-category"
export { migrateHookNames } from "@oh-my-opencode/utils/migration/hook-names"
export { getSidecarPath } from "@oh-my-opencode/utils/migration/migrations-sidecar"
export { migrateModelVersions } from "@oh-my-opencode/utils/migration/model-versions"
