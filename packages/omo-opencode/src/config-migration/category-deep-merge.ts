import { canonicalizeLegacyCategoryNames } from "@oh-my-opencode/omo-config-core"

import type { ConfigMigrationTransformResult } from "./transform-types"

// Use a fresh marker even for configs that already ran the deep merge.
export const CATEGORY_RETIREMENT_MIGRATION_ID = "2026-12-category-retirement"

export function transformCategoryDeepMerge(document: unknown): ConfigMigrationTransformResult {
  const { document: canonicalized, renames } = canonicalizeLegacyCategoryNames(document)
  return {
    diagnostics: renames.map((rename) =>
      rename.dropped
        ? `${rename.path} removed: ${rename.canonical} is already configured`
        : `${rename.path} renamed to ${rename.canonical}`,
    ),
    document: canonicalized,
  }
}
