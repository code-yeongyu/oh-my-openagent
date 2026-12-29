# prompts-core - Markdown Prompts and Variant Routing (Core)

Owns the mode and planning-role prompts as markdown in `prompts/`, bundles them at build time through Bun's `.md` text loader, and picks a variant per model. It is harness-neutral: `test/opencode-coupling-audit.test.ts` rejects `@opencode-ai/*` imports.

| Directory in `prompts/` | Content |
|-------------------------|---------|
| `ultrawork/` | `default`, `gpt`, `gemini`, `glm`, `planner`, plus `codex` for the Codex edition |
| `atlas/` | The OpenCode orchestration role, one file per model family |
| `prometheus/` | `default` only, with no model routing |
| `mode/` | `hyperplan`, `team` |

## Rules

- Edit prompt text in `prompts/**/*.md`. The `src/*-prompts.ts` files only import and register it.
- `resolveVariant` returns `planner` for the Prometheus agent when that variant exists, then the first table key whose matcher accepts the model, then `default`. Table order therefore matters: list a specific variant (`kimi-k2-7`) before its general one (`kimi`).
- The Codex edition reads `ultrawork/codex.md` through the package export `./prompts/ultrawork/codex.md` and generates copies from it. Keep that path stable and regenerate the Codex copies after an edit: `packages/omo-codex/plugin/components/ultrawork/scripts/sync-directive.mjs`.
- Per-model system prompts do not live here. OpenCode imports Senpi's `@code-yeongyu/senpi/prompt-presets` through `packages/omo-opencode/src/agents/native-model-prompt.ts`.
- `model-core` and `utils` are peer dependencies.

Test with `bun run --cwd packages/prompts-core test`.
