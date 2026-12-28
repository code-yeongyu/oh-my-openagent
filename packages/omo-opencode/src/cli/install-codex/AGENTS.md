# src/cli/install-codex/ - Codex Installer Re-exports

Every module here except `install-codex-test-fixtures.ts` is a one-line re-export of [`packages/omo-codex/src/install/`](../../../../omo-codex/src/install/AGENTS.md). Change installer behavior there, not here. The entry point is `runCodexInstaller()`, reached through `install --platform=codex` or `npx lazycodex-ai install`.

A change to the installer needs the `codex-qa` skill, because it writes to the user's `~/.codex/`.

## Rules for the installer

- Do not use a TOML parser to edit `config.toml`. The text editor in `toml-section-editor.ts` keeps the user's comments, ordering and unknown sections.
- Keep the copy-to-temp then rename promotion in the plugin cache install. Writing directly into a live cache can corrupt it.
- When you add or remove a managed agent, update the name lists in both `codex-config-agents.ts` and `codex-cleanup-config.ts`. If they differ, uninstall leaves files behind.
- Keep retired agent names in the legacy purge lists, so that upgrades still remove their config blocks and files.
- On Windows the Git Bash preflight only discovers an existing install. It never installs anything on the system.
