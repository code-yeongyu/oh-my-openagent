# bootstrap: Codex SessionStart runtime provisioner

Finishes setup for installs that did not go through the npx installer. On each `SessionStart` the hook checks whether this plugin version is already set up; if not, it starts a detached worker and tells the user to restart when it completes.

The worker takes both the bootstrap and auto-update locks and re-checks completion under the locks. It runs these steps:

- `setup` (`src/setup.ts`): Git Bash check, agent TOML linking, `config.toml` blocks with hook trust hashes, `git_bash` MCP env, component bins and the `omo-agent-toolkit` wrapper.
- `comment-checker` (`src/comment-checker.ts`): Reuse the installed checker or provision the pinned release for the host platform under `PLUGIN_DATA`. If setup already completed on this version and the checker has not been provisioned or attempted, run just this step.
- `sg` (`src/provision.ts`): the pinned ast-grep binary under `<CODEX_HOME>/runtime/ast-grep/`. It is skipped when a binary already resolves, unless `OMO_BOOTSTRAP_FORCE_PROVISION=1`. A binary that fails its version probe is deleted.

## Where to look

| Task | Location |
|------|----------|
| Add a worker step | `defaultWorkerSteps()` in `src/worker.ts`; return `{ degraded }` |
| Skip and lock rules | `src/hook.ts`, `bootstrapLocks()` in `src/environment.ts` |
| Installer behavior | `packages/omo-codex/src/install/`, which `src/setup.ts` wraps |
| Install-flow and `CODEX_HOME` detection | `src/environment.ts` |
| Windows hook entry | `scripts/bootstrap.ps1` |
| Windows dispatcher for all other hooks | `scripts/node-dispatch.ps1` |
| Orchestration tests | `packages/omo-codex/plugin/test/bootstrap-*.test.mjs` |

## Invariants

- Runtime failures never exit non-zero, because this runs at session start. The error channel is the `degraded` list in `<PLUGIN_DATA>/bootstrap/state.json`, plus `bootstrap.log` and the `npx lazycodex-ai doctor` hint. Only CLI usage errors and the manual `download` command exit 1.
- A degraded run still sets `completedForVersion`, so it is not retried until the version changes. Use `worker --once` to force a rerun.
- Never persist state, staging files or logs under `PLUGIN_ROOT`, the cache Codex manages. Use `PLUGIN_DATA`, which defaults to `~/.local/share/lazycodex`. The only write to `PLUGIN_ROOT` is the Windows `git_bash` env stamp in `.mcp.json`.
- Never write permission keys. `updateCodexConfig` is called with `autonomousPermissions: false`; approval, sandbox and network policy change only through installer flags.
- Downloads are verified against a pinned sha256 before use. They do not tunnel through HTTP proxies.
- `manifests/node.json` is committed and never generated at build time, so builds stay offline. To move the Node pin, run `node scripts/generate-manifests.mjs [--node-version <x.y.z>]`, then review and commit the diff.
- Unit tests inject `fetchImpl` and never use the network.

## Windows

- Codex runs hooks through `%COMSPEC%`, so Node may be missing from `PATH`. `bootstrap.ps1` tries `NODE_REPL_NODE_PATH` (environment, then `config.toml`), an already provisioned portable Node, the common install directories and `PATH`. Only then does it download the pinned zip into `<CODEX_HOME>/runtime/node/`.
- After trying that download, it looks for Git Bash, and saves `OMO_CODEX_GIT_BASH_PATH` in the user environment when Git Bash was found through `PATH`.
- It must stay compatible with Windows PowerShell 5.1, never change the user `PATH`, and always exit 0. It logs to `<PLUGIN_DATA>/bootstrap/ps-bootstrap.log`.
- `node-dispatch.ps1` must be started by absolute PowerShell path with `-File`, so paths arrive as arguments and never as shell text. It skips non-rooted `PATH` entries, because the hook runs in the project's directory.

## Build and shipping

- Keep this package out of the plugin `workspaces` array. `plugin/scripts/build-components.mjs` builds it separately so the bundler can inline `packages/omo-codex/src/install/` and `packages/utils/src/ast-grep/`.
- Root `package.json` `files` lists `dist/cli.js`, `bootstrap.ps1` and `node-dispatch.ps1` by name. Update it if you move them.
- `scripts/build.mjs` keeps an existing `dist/cli.js` when esbuild fails, so check the build output before testing a change.
- Tests: `bun test test/*.test.ts`.
