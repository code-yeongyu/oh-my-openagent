# omo-config-core

`@oh-my-opencode/omo-config-core` is the config surface for every omo harness: the `omo.json` Zod schema, the layered loader, the model catalog resolver, the comment-preserving writer and the legacy-config migration engine. `packages/omo-opencode`, `packages/omo-senpi`, `packages/senpi-task`, `packages/omo-native` and `packages/omo-codex` all read config through it.

- All IO goes through injected filesystem ports. Do not import a harness or an adapter; `script/shared-core-extraction-guard.test.ts` enforces this.
- The package keeps no workspace dependencies, only `jsonc-parser` and `zod`. Small helpers that also exist in `packages/utils` are local copies on purpose.

## Where to look

| Path | Purpose |
|------|---------|
| `src/schema/config.ts` | `OmoConfigSchema` (merged config) and `OmoConfigLayerSchema` (one file). Each settings section has its own file beside it. |
| `src/schema/harness.ts` | Harness ids and the legacy alias. |
| `src/loader/paths.ts`, `loader.ts`, `resolution.ts` | Layer discovery, load and merge, harness and profile view. |
| `src/loader/layer-validation.ts`, `prune-invalid-leaves.ts` | Dropping only the invalid part of a layer. |
| `src/loader/diagnostic-lines.ts` | The doctor lines both editions print. |
| `src/models/` | `models` catalog references, denylist and provider allowlist. |
| `src/writer/` | `updateOmoConfig` and `applyOmoConfigEdit`. |
| `src/migration/` | Lock and journal transaction engine for legacy files. |

## Changing the schema

- A new key usually needs both schemas: the full one with defaults, and the partial `*Layer` one without. A default in a layer schema would override a value set in a lower layer.
- Both root schemas are strict, so a key missing from them is stripped as unknown. Add it to the profile and harness-block shapes too if it can be set there.
- The harness blocks are `[opencode]`, `[native]` and `[codex]`. `[senpi]` is the accepted legacy spelling of `[native]`: the loader renames it and reports `deprecated-keys`. Write `[native]` in new code and docs.
- Retired category names are renamed the same way (`legacy-category-names.ts`), so an old file keeps working even when the migration could not rewrite it.
- Category keys must match `packages/omo-opencode/src/config/schema/categories.ts`, camelCase names included. `tests/omo-config-category-drift.test.ts` fails otherwise, so change both sides together.
- Never edit or commit `assets/omo.schema.json`; only the release writes it (#13256), so the published file describes the last release. `bun run build:omo-schema` writes a local copy to `dist/omo.schema.json`.

## Loading

- Layers merge in this order, later wins: the user layer, then project layers from the farthest ancestor to the nearest.
- The merged document then resolves shared base, `[harness]`, `profiles.<P>`, `profiles.<P>.[harness]`. Defaults apply once, after that.
- Objects deep-merge; scalars and arrays replace. Two keys differ: `exclude_models` is a union across layers, and `task.allowedProviders` can only narrow. A malformed allowlist allows nothing.
- The profile comes from the caller, else `OMO_PROFILE`, `OCX_PROFILE`, or an `OPENCODE_CONFIG_DIR` ending in `profiles/<name>`.
- The user layer is `~/.omo/omo.jsonc`, else `omo.json`. `OMO_HOME` moves it, and an engine running with `contextFiles.agentDirOnly` reads its own agent directory instead. There is no XDG or `%APPDATA%` location, and `legacy-user-config-purge.test.ts` fails if one returns.
- Project layers are `<dir>/.omo/omo.jsonc`, else `omo.json`, from `cwd` upward. The walk stops at the home directory, so the user layer is never also read as a project layer.
- Bad config never throws. An unknown key is stripped, an invalid value is pruned on its own, and each yields a diagnostic. A whole layer is dropped only when its root is not an object, it tries to set prototype keys, or nothing valid can be kept.

## Safety rules

- Symlinked project `.omo` directories and config files are refused, for reading and for writing.
- `__proto__`, `prototype` and `constructor` keys are dropped at every depth of a merge.
- The writer rejects a target that is not valid JSONC, backs up an existing file first, and writes through a temporary file and a rename. Every failure is an `OmoConfigWriteError` that names the operation.
- Edit files only through `applyOmoConfigEdit`, which keeps the user's comments, indentation and trailing commas (#9777).
- The migration engine takes an owner-aware lock, recovers an interrupted journal before it evaluates any predicate, and never overwrites a value the target already has. `_migrations` marks finished migrations per target.

## QA

```sh
bun check --no-script --all -p packages/omo-config-core/tsconfig.json
bun test packages/omo-config-core
bun test tests/omo-config-category-drift.test.ts   # after a category schema change
```
