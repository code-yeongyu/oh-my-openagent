# src/shared/ - Shared Adapter Utilities

Cross-cutting helpers for the plugin. Many files only re-export a Core package (`utils`, `model-core`, `tmux-core`, `skills-loader-core`) or bind its dependencies. Check for that before you edit, and change behavior in the Core package.

## Where to look

| Task | Location |
|------|----------|
| Model resolution | `model-resolver.ts`, `model-resolution-pipeline.ts`. The logic is in `packages/model-core`. |
| Fallback chains | `model-requirements.ts` re-exports `packages/model-core/src/agent-model-requirements.ts` and the category chains |
| Agent names, order, permissions | `agent-display-names.ts`, `agent-ordering.ts`, `agent-sort-shim.ts`, `agent-tool-restrictions.ts`. Read [`plugin-handlers/AGENTS.md`](../plugin-handlers/AGENTS.md) first. |
| Internal prompts to a session | `prompt-async-gate.ts`, `live-server-route.ts` |
| Tmux | `tmux/`, see [`tmux/tmux-utils/AGENTS.md`](tmux/tmux-utils/AGENTS.md) |
| Legacy names (agents, hooks, models) | `migration.ts`. The maps are in `packages/utils/src/migration/`. Config file migration is in [`src/config-migration/`](../config-migration/AGENTS.md). |
| Move `.sisyphus/` state to `.omo/` | `legacy-workspace-migration.ts` |
| Logging | `logger.ts` writes `oh-my-opencode.log` in the OS temp directory |

Model resolution picks the first match: UI or user override, category default, provider fallback chain, system default.

## Rules

- OpenCode can host the plugin outside Bun, for example in Electron. Use `bun-file-shim.ts`, `bun-spawn-shim.ts` and `bun-which-shim.ts` instead of the `Bun` global. `opencode-adapter-bun-runtime-audit.test.ts` and `dist-bundle-bun-globals.test.ts` check this.
- Send internal prompts through the prompt gate (`dispatchInternalPrompt`), not through `session.promptAsync`. `prompt-async-route-audit.test.ts` fails on a raw call.
