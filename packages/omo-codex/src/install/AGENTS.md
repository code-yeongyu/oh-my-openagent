# src/install: Codex installer source

The source of truth for `lazycodex` install, update and cleanup. Users run it under Node through the generated bundle `scripts/install-dist/install-local.mjs`, so it must not use Bun-only APIs at runtime.

After changing anything here, or a workspace package it imports, run `bun run build:codex-install` and commit the bundle. `script/codex-install-bundle-freshness.test.ts` fails on a stale one. The bootstrap component also inlines these modules, so check `plugin/components/bootstrap/src/setup.ts` when you change a shared function.

## Where to look

| Task | Location |
|------|----------|
| Orchestration | `install-codex.ts` (`runCodexInstaller`), `install-local-cli.ts` (CLI) |
| `config.toml` updates | `codex-config-toml.ts` (`updateCodexConfig`), which composes the `codex-config-*` mutators |
| TOML primitives | `toml-section-editor.ts`, `toml-setting-reader.ts` |
| Plugin cache, bins, MCP manifest | `codex-cache*.ts` |
| Marketplace snapshot | `codex-marketplace-snapshot.ts` |
| Agent TOMLs | `link-cached-plugin-agents.ts`, `preserved-agent-settings.ts`, `retired-managed-agent-purge.ts`, `managed-agent-*-defaults.ts`, `default-agent-role.ts` |
| User model overrides for agents | `codex-agent-config.ts`; only the `[codex]` block applies, because shared `agents` entries carry OpenCode model ids |
| Cleanup | `codex-cleanup*.ts` |
| Updates and delegated commands | `lazycodex-manual-update.ts`, `lazycodex-delegated-command.ts` |

## Install targets

- Plugin cache: `<codexHome>/plugins/cache/sisyphuslabs/omo/<version>/`. This cache is also the marketplace source registered in `config.toml`.
- Marketplace snapshot: `<codexHome>/.tmp/marketplaces/sisyphuslabs/plugins/omo/`. Agent TOMLs are copied from it into `<codexHome>/agents/` as regular files, so they survive cache pruning.
- Bins go to the explicit `binDir` or `CODEX_LOCAL_BIN_DIR`, else `<codexHome>/bin` when `CODEX_HOME` is non-default, else `~/.local/bin`. The runtime wrapper is named `omo-agent-toolkit` and needs a built root `dist/cli`.
- The chosen bin directory is recorded in `.installed-bin-dir.json` inside the installed plugin version, because `CODEX_LOCAL_BIN_DIR` is often a one-shot override. Cleanup must read it before removing managed state.
- The installer also repairs project-local `.codex/config.toml` files found from `OMO_CODEX_PROJECT` or the current directory, writing a backup first.

## Platform rules

- On Windows, Git Bash must be found through `OMO_CODEX_GIT_BASH_PATH`, the standard install locations or `PATH`. Otherwise the install stops with manual instructions; it never runs `winget`.
- Off Windows, the `git_bash` server stays in the manifest with `enabled = false`, and the two git-bash hooks are removed from the installed plugin.
- On Windows, `codex-windows-powershell.ts` pins hook commands to the verified absolute PowerShell path.

## Invariants

- Never rewrite `config.toml` wholesale. Mutators edit text through `toml-section-editor.ts` so comments, order and unknown sections survive, and the result is written with `codex-config-atomic-write.ts`.
- Never remove a path that resolves to the filesystem root or lies outside the targets allowed by `codex-cleanup-safety.ts`. Under `runtime/`, only `ast-grep` and `node` are managed.
- Never treat a binary or symlink as managed without proof of ownership. Removal requires a known bin name and either the installer's marker or a link to a managed component target.
- `doctor` delegated from inside the `lcx-doctor` skill must refuse to start another doctor (`LAZYCODEX_DOCTOR_LCX_ACTIVE`).
- `codex-multi-agent-v2-config.ts` follows the same V2 and thread-cap rules as the plugin migration; see `plugin/scripts/AGENTS.md`. It never enables V2. It keeps an existing `multi_agent_v2 = false` shorthand as table form for V1 or unknown models, and removes the disable for V2 models.

## Tests

- Tests are colocated Bun tests on real temporary directories. Use `scripts/codex-install-sandbox.ts`, which rejects any path outside the sandbox; without it the installer falls back to the real home.
- Source imports omit the `.ts` extension.

```bash
bun test packages/omo-codex/src/install/<file>.test.ts
bun run --cwd packages/omo-codex test
bun run --cwd packages/omo-codex typecheck
```
