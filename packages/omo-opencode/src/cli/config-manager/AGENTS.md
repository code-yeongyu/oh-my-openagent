# OpenCode installer configuration

`../install.ts` selects `../cli-installer.ts` or `../tui-installer.ts`. Follow the OpenCode branch in each installer. These helpers do not configure the OmO Native launcher.

## Detect the target

- `detect-current-config.ts` reads the existing plugin and provider selections. `opencode-config-format.ts` prefers `opencode.jsonc` over `opencode.json` and targets JSON when neither exists.
- `opencode-binary.ts` probes `opencode --version`, then `opencode-desktop --version` if needed. A successful probe initializes the module-level binary, version and paths in `config-context.ts`. Use `resetConfigContext` between tests that change the environment.
- `parse-opencode-config-file.ts` calls shared `parseJsonc` in `parseOpenCodeConfigFileWithError`. Check the error before writing: empty, whitespace-only and non-object inputs are not valid configs.

## Follow the writes in order

1. `add-plugin-to-opencode-config.ts` registers the server plugin. For existing JSONC it uses `jsonc-parser`'s `modify` and `applyEdits` on the `plugin` field. Preserve unrelated comments when changing this path.
2. `add-tui-plugin-to-tui-config.ts` provides `ensureTuiPluginEntry` for the separate TUI config. Plugin startup also calls it.
3. `refresh-opencode-plugin-sandbox.ts` provides `refreshOpenCodePluginSandboxes` to clear stale package caches. Both installers treat TUI and cache failures as warnings.
4. `write-omo-config.ts` runs startup migration, merges the output of `generate-omo-config.ts` with existing settings and calls `updateOmoConfig` from `omo-config-core` for the user `[opencode]` section.

`bun-install.ts` is a separate helper, not the final installer step. The auto-update hook calls `runBunInstallWithDetails` to run `bun install` in a package workspace with a 60-second timeout. There is no npm fallback.
