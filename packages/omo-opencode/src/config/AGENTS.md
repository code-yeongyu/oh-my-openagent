# src/config/ - Plugin Config Schema and Validation

`schema/oh-my-opencode-config.ts` composes `OhMyOpenCodeConfigSchema` (Zod v4) from one file per section. `validate.ts` loads, validates, merges and migrates the config. File discovery and layering come from [`packages/omo-config-core`](../../../omo-config-core/AGENTS.md).

## How a config is loaded

`validatePluginConfig(directory)` merges views from `src/plugin-config/omo-config-chain.ts` in this order, later views winning:

1. The shared base of every layer (user, then project from farthest to nearest).
2. The `[opencode]` block of every layer.
3. The selected profile's base, then the profile's `[opencode]` block.
4. Resolved model references, then `task.allowedProviders`.

So a user-level `[opencode]` value beats a project-level shared value. Keys that exist only in this plugin's schema must be written inside `[opencode]`: the shared schema in `omo-config-core` is strict and strips top-level keys it does not know.

- `agents`, `categories`, `team_mode` and `claude_code` deep-merge. `disabled_*` lists and `agent_definitions` are unions. Every other key is replaced (`src/plugin-config/config-merger.ts`).
- Each top-level key is parsed on its own, so an invalid section is dropped without losing the rest of the file.
- `mcp_env_allowlist` and `browser_automation_engine.playwright_mcp_args` are honored only from the user file's `[opencode]` block, including a profile's. This is a security boundary: a project must not widen env access or set process arguments (`protectUserFields`).
- `task.allowedProviders` can only narrow across layers.

## Deprecated keys still parsed

- `ralph_loop` maps to `goal`, and explicit `goal` values win. `RalphLoopConfigSchema` is not part of the root schema.
- `start_work` maps to `ulw_execute` unless `ulw_execute` is set.

## Adding a field

1. Add the Zod schema in `schema/{name}.ts` and the field in `oh-my-opencode-config.ts`. Use snake_case.
2. If the field belongs to agents, categories or another section that `omo-config-core` also defines, change both sides. `schema/core-schema-parity.test.ts` and `tests/omo-config-category-drift.test.ts` fail on drift.
3. For a new hook, add its name to `HookNameSchema` in `schema/hooks.ts` so that `disabled_hooks` can name it. For a new command, use `BuiltinCommandNameSchema` in `schema/commands.ts`.
4. Do not commit `assets/oh-my-opencode.schema.json`. Only the release regenerates it (#13256). `bun run build:schema` writes a local copy to `dist/`.

Removed browser providers are rejected with a migration message that does not echo the input, because a misplaced value can be a credential (#10975).
