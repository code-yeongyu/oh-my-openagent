# src/config-migration/ - Legacy Config Discovery and Transforms

This directory finds legacy config files and builds the plans that move their content into `omo.jsonc`. The engine that executes a plan (lock, journal, merge, atomic commit, backups) is in `packages/omo-config-core/src/migration/`. The plugin runs the plans from `src/startup-migration.ts`, and `packages/omo-senpi/src/components/config-startup/` uses the same plans.

## Where to look

| Task | Location |
|------|----------|
| Which files count as legacy | `discovery.ts`, `discovery-roots.ts`, `discovery-paths.ts` |
| Plan list and order | `migration-plans.ts` (`createLegacyConfigMigrationPlans`) |
| Legacy file transforms | `transform-opencode.ts`, `transform-config-jsonc.ts` |
| In-place rewrites of an existing `omo.jsonc` | `reasoning-unification.ts`, `category-deep-merge.ts`, `harness-native-rename.ts`, `subscription-provider-rename.ts` |
| Migration ids already recorded in legacy files | `legacy-history.ts` |

## Rules

- Keep transforms pure. They take loaded sources and return a `ConfigMigrationTransformResult`; the engine does all file writes. Never write config files from this directory.
- Each migration has a stable id that is recorded in the target's `_migrations`. Never reuse or rename a shipped id.
- Never delete a legacy source. The engine moves it to its backup path after the target is written.
- Values already in the target win over migrated values, and each skipped conflict is reported.
- Give a new in-place rewrite a `shouldRun` content check. Without one, every existing config is rewritten and marked even when nothing in it applies.
