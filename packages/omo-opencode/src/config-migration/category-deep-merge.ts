import { canonicalizeLegacyCategoryNames } from "@oh-my-opencode/omo-config-core"

import type { ConfigMigrationTransformResult } from "./transform-types"

// A new id, not the 2026-09-category-deep-split one: a config that ran the split carries its marker,
// which would otherwise skip this rewrite of the split names back to `deep` (#16620).
export const CATEGORY_DEEP_MERGE_MIGRATION_ID = "2026-12-category-deep-merge"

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
