# src/cli/ - Command Line Interface

`index.ts` calls `runCli()` in `cli-program.ts` (Commander.js). `runtime-commands.ts`, `cleanup-command.ts` and `mcp-oauth/index.ts` register the commands that `cli-program.ts` does not define inline.

## Commands

| Command | Notes |
|---------|-------|
| `install` (alias `setup`) | `install.ts` selects the TUI or the non-interactive installer. OpenCode config writes live in [`config-manager/`](config-manager/AGENTS.md). |
| `run <message>` | Non-interactive session. See [`run/AGENTS.md`](run/AGENTS.md). |
| `doctor` | Health checks. See [`doctor/AGENTS.md`](doctor/AGENTS.md). |
| `config migrate` | Runs `runOpenCodeStartupMigration`. `--dry-run` prints the transform and the backup move plan. |
| `cleanup` (alias `uninstall`) | Removes the managed Codex Light state |
| `mcp oauth login <server-name>`, `logout`, `status` | OAuth tokens for MCP servers |
| `boulder` | Prints the work state from `.omo/boulder.json` |
| `worktree-sweep` | Dry run unless `--apply` is given. Skips worktrees owned by other tools (`DEFAULT_EXCLUDE_PREFIXES` in `worktree-sweep/classify.ts`). |
| `ulw-loop` | Runs the Codex ulw-loop CLI |
| `refresh-model-capabilities`, `get-local-version`, `version` | Model cache refresh and version output |

## Install platforms

`install --platform` accepts `opencode` (default), `codex`, `both` and `native`.

- `codex` and `both` go through [`install-codex/`](install-codex/AGENTS.md).
- `native` goes through `install-native/`. It clears a stale global `omo` left by an old oh-my-openagent or oh-my-opencode release, installs `omo-ai` with bun (npm as the fallback), and checks that the `omo` on `PATH` belongs to omo-ai. The cleanup removes only the conflicting bin, never the package.
- `omo-ai` follows the plugin's channel: `omo-ai@beta` for a prerelease build, plain `omo-ai` for a stable one.
- User-facing text must advertise the command from `formatNativeInstallEntryCommand`, not the raw package install. The raw install skips the stale-bin cleanup and the `PATH` check.
- `native-dev` appears only when `OMO_ENABLE_NATIVE_DEV_PLATFORM=1` (or the older `OMO_ENABLE_SENPI_PLATFORM=1`) is set, and it needs a source checkout.

## Models written at install time

There is no single global provider priority. `model-fallback.ts` walks each agent's and category's own chain from `packages/model-core` and picks the first available provider. Explore has its own order in that file, and an OpenAI-only setup uses `openai-only-model-catalog.ts`. Hephaestus is written only when one of its required providers is available.
