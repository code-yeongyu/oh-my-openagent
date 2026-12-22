# git-bash: Windows git_bash MCP reminder hook

A hook that steers Windows Codex sessions toward the `git_bash` MCP. `PreToolUse` on `^Bash$` injects one reminder per session, and `PostCompact` clears the marker so the reminder returns after compaction.

This component is not the MCP server. The server is declared in [`plugin/.mcp.json`](../../.mcp.json) and implemented in [`packages/git-bash-mcp`](../../../../git-bash-mcp/AGENTS.md).

All logic is in `src/codex-hook.ts`; `src/cli.ts` dispatches `hook pre-tool-use` and `hook post-compact`.

## Notes

- The hook must never block the user's Bash call. Both hook paths swallow parse and filesystem errors, print nothing and exit 0.
- `isWindowsHost` accepts `win32` or any of `OS=Windows_NT`, `ComSpec` and `SystemRoot`, so bash-hosted shells on Windows count.
- The marker is `<PLUGIN_DATA>/git-bash-reminder/<session_id>.seen`, falling back to `~/.codex/omo-git-bash/`. The session id is sanitized because it becomes a file name.
- `npm run build` uses `tsc`; `npm test` runs `bun test`, not vitest.

## Install-time handling (`packages/omo-codex/src/install/`)

- `codex-git-bash-hooks.ts` removes this component's two aggregate hooks from installs off Windows. It lists them by file name, so rename them in both places.
- `codex-cache-bundled-mcps.ts` copies the MCP dist into the plugin cache and rewrites the `.mcp.json` argument to its absolute path there. `packages/omo-opencode/src/cli/doctor/checks/codex-components.ts` and `script/lazycodex-marketplace-validation.ts` must therefore keep accepting absolute paths.
- `codex-config-plugins.ts` enables the server only on Windows with Git Bash resolved.
- `codex-git-bash-mcp-env.ts` stamps `OMO_CODEX_GIT_BASH_PATH` into the server `env` on Windows when that variable is set.
