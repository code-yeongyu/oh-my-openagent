# src/ - OpenCode Plugin Source

## QA is mandatory for every change here

Everything under `src/` runs inside OpenCode, so every change must be exercised against real OpenCode before you commit or push. There is no size exemption. A clean typecheck and a green `bun test` are not QA.

Run the `opencode-qa` skill (`.agents/skills/opencode-qa/`):

1. Map the affected surface with the skill router (CLI, server and SSE, TUI smoke, or DB inspection) before and after the change.
2. Run anything that spawns OpenCode in an isolated XDG sandbox: point `XDG_DATA_HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME` at temp directories. Never write to the real `~/.local/share/opencode/opencode.db`. Prove it by comparing `SELECT count(*) FROM session` before and after.
3. For a lifecycle hook, prove that the matching event reached the wire (`scripts/sse-hook-probe.sh --event <name>`). For a tool, drive it through `opencode run --format json` and assert on the structured events.
4. Use tmux for TUI smoke (`scripts/tui-smoke.sh`) and interactive driving. Assert real behavior through `opencode run` or the server API and SSE, not the pane text.

Write the evidence to `.omo/evidence/<YYYYMMDD>-<short-slug>/`: the exact commands and output, the before/after isolation proof, and the new behavior observed on real OpenCode. The directory is gitignored, so the PR body carries the summary. Without evidence the QA does not count, and the change must not be committed or pushed. The root [`AGENTS.md`](../../../AGENTS.md) has the full rule.

## Entry points

| File | Purpose |
|------|---------|
| `index.ts` | Build entry. Default-exports the V1 plugin module (`id`, `server`) plus `setup` for OpenCode 2. `index.export-shape.test.ts` guards the export shape. |
| `testing/create-plugin-module.ts` | The real startup sequence, despite the directory name. See [`testing/AGENTS.md`](testing/AGENTS.md). |
| `opencode-v2/server-entry.ts` | OpenCode 2 entry. It only registers and logs a notice; the V1 `server` export does all the work. |
| `tui.ts` | TUI-side entry for the sidebar and side conversations. It runs in a different process from the server plugin. |
| `plugin-interface.ts` | Wires 12 OpenCode handlers. The two compaction handlers and `dispose` are wired in `testing/create-plugin-module.ts`. |
| `create-managers.ts` | Tmux, background, skill MCP, monitor, sidebar mirror and config-handler managers, plus their shutdown cleanup. |
| `create-tools.ts` | Skill context, categories and the tool registry. |
| `create-hooks.ts` | Core, continuation and skill hook composition. |
| `config/validate.ts` | `validatePluginConfig`, the config loader. `plugin-config.ts` is a thin wrapper over it. |
| `startup-migration.ts` | Runs the legacy config migrations before config loads. |

The hooks in each tier are listed in the return objects of `plugin/hooks/create-*-hooks.ts`; [`hooks/AGENTS.md`](hooks/AGENTS.md) describes them.

## Directories without their own AGENTS.md

- `generated/`: the model capabilities snapshot. The refresh rules are in the root file.
- `help/`: CLI help schemas.
- `locales/`: `en` and `zh` strings.
- `types/`: ambient declarations.

## Conventions

- Many files are one-line re-exports of `packages/*-core`. Check for `export * from "@oh-my-opencode/..."` before you edit, and change behavior in the Core package.
- Look in `shared/` before adding a helper. Duplicate utilities are flagged in review.
- Path aliases are forbidden. Use relative imports inside this package and `@oh-my-opencode/*` names for other packages.
