# packages/omo-codex: Codex CLI Light Edition (lazycodex)

`@oh-my-opencode/omo-codex` is the Codex harness adapter: a vendored Codex plugin (`plugin/`), a TypeScript installer (`src/install/`) and telemetry (`src/telemetry/`). The root [`AGENTS.md`](../../AGENTS.md) owns the edition overview and the publish pipeline.

## QA is mandatory for every change here

A change to the plugin, a component, the installer, config migration, telemetry or hook wiring must be exercised in a real Codex, using this repository's local build installed into an isolated `CODEX_HOME`. A typecheck or a green `bun test` is not QA. Do not commit or push without recorded evidence.

1. Run the `codex-qa` skill (`.agents/skills/codex-qa/`). It uses an isolated home and a local mock model, and it checks that the real `~/.codex/config.toml` did not change. Never QA with the published package or against the real `~/.codex`.
2. For a manual install, set both paths. Without `OMO_CODEX_PROJECT` the installer also repairs `.codex/config.toml` files it finds from the current directory upward. Codex exits with an error if `CODEX_HOME` does not exist.
   ```bash
   QA_ROOT="$(mktemp -d)"
   export CODEX_HOME="$QA_ROOT/codex" OMO_CODEX_PROJECT="$QA_ROOT/proj" OMO_CODEX_DISABLE_POSTHOG=1
   unset CODEX_LOCAL_BIN_DIR   # it overrides the isolated bin directory
   mkdir -p "$CODEX_HOME" "$OMO_CODEX_PROJECT"
   node packages/omo-codex/scripts/install-local.mjs install
   ```
3. Confirm in that home that `omo@sisyphuslabs` is enabled in `config.toml`, that the plugin loads under tmux, and that the hooks you touched fire. Confirm that the real `~/.codex/config.toml` is unchanged.
4. Run the gate: `bun run test:codex`. CI runs it in full on Ubuntu and runs platform smoke tests on macOS and Windows.
5. Record the evidence under `.omo/evidence/<YYYYMMDD>-<short-slug>/`: the isolated-install transcript, proof that the real home is untouched, exact commands with output, and the new behavior observed inside Codex. The directory is gitignored; summarize it in the PR body.

`bun run install:codex-dev` is dogfooding, not QA. It uninstalls and replaces the install in your real home, stamping the version as `dev` so the hook prefix reads `(OmO dev)`.

## Identity

- The Codex marketplace is `sisyphuslabs` and the plugin is `omo`, enabled as `omo@sisyphuslabs`. The marketplace is never named `lazycodex`.
- `lazycodex-ai` is the live npm package. `lazycodex` is a root bin alias and the `code-yeongyu/lazycodex` repository, not an npm package.
- `@oh-my-opencode/omo-codex` is private and ships through the root `package.json` `files` array. The shipped plugin bundle is a different package, `@sisyphuslabs/omo-codex-plugin`.

## Where to look

| Area | Location |
|------|----------|
| Plugin bundle, hook wiring, component conventions, `[codex]` config | [`plugin/AGENTS.md`](plugin/AGENTS.md) |
| Build and sync scripts, `config.toml` migration, auto-update | [`plugin/scripts/AGENTS.md`](plugin/scripts/AGENTS.md) |
| Installer behavior, cleanup, bin directory, model catalog fallback | [`src/install/AGENTS.md`](src/install/AGENTS.md) |
| Published installer entrypoints and the generated bundle | [`scripts/AGENTS.md`](scripts/AGENTS.md) |
| Daily-active telemetry | [`src/telemetry/AGENTS.md`](src/telemetry/AGENTS.md) |
| Subagent roles, the managed `default` role, the spawn guard | [`SUBAGENT-ROUTING.md`](SUBAGENT-ROUTING.md) |
| Marketplace manifest and notes | `marketplace.json`, `MARKETPLACE.md` |

## Changing the default model

These places must agree, so change them together:

1. `plugin/model-catalog.json`, `FALLBACK_CATALOG` in `plugin/scripts/migrate-codex-config/catalog.mjs`, and `src/install/codex-model-catalog.ts` hold the same profile. Check them with `bun packages/omo-codex/scripts/check-model-catalog-parity.mjs`.
2. Add the outgoing default to `managedProfiles` in all three. A root model that matches neither the current catalog nor a managed profile, and that the migration did not write itself, is kept as the user's choice.
3. Update the agent TOMLs in `plugin/components/ultrawork/agents/` and the upgrade chain in `src/install/managed-agent-reasoning-defaults.ts`, which lets existing installs move without losing a customized effort.
4. Add the model to the context table in `plugin/components/rules/src/post-compact-budget.ts`. An unlisted model falls back to a 200k window.
5. Update the pins in `plugin/test/aggregate-model-catalog.test.mjs`.

## Marketplace sync

`script/sync-lazycodex-marketplace.ts <source-root> <lazycodex-root>` copies files into the `lazycodex` repository; it is not a git subtree. It writes `marketplace.json` both at the repository root, where `codex plugin marketplace add` looks, and under `.agents/plugins/`. It replaces `plugins/omo/`, bundles the MCP and root CLI runtimes, rewrites `.mcp.json` paths, and validates the result with `script/lazycodex-marketplace-validation.ts`.
