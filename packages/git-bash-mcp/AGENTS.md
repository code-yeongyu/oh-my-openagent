# git-bash-mcp - Windows Git Bash stdio MCP (MCP layer)

Stdio MCP server `git_bash` for the Codex edition on native Windows. It resolves Git Bash's `bash.exe` and runs commands through `bash.exe -lc`. The OpenCode edition does not register it.

The stdio server exits at once unless it runs on Windows with Git Bash installed (`runMcpStdioServer` in `src/mcp.ts`). To test `which_bash` or `diagnose` elsewhere, call `handleGitBashMcpRequest` directly.

## TOOLS SERVED

- `which_bash`: resolve the `bash.exe` path.
- `diagnose`: report whether Git Bash execution is available, and why not.
- `run`: run `command` with an optional `timeout` (up to 30 min), `workdir` and `description`. `tools/list` omits it when Git Bash cannot run.

## KEY FILES

| File | Role |
|------|------|
| `cli.ts` | Bin `omo-git-bash`; the `mcp` subcommand starts the stdio server |
| `mcp.ts` | `handleGitBashMcpRequest()` + tool registration over `runJsonRpcStdioServer` |
| `runner.ts` | `runGitBashCommand()`: spawn, temp-file output capture, timeout kill |
| `git-bash-resolver.ts` | re-exports `resolveGitBash(ForCurrentProcess)` from `@oh-my-opencode/utils/runtime` |

## NOTES

- **Bun toolchain**, unlike `lsp-tools-mcp` and `lsp-daemon`: build with `bun run build:git-bash-mcp` from the root, test with `bun test`. The output in `dist/` runs under Node.
- **The idle timeout stays disabled:** Codex does not restart an exited stdio server, so an idle exit would break a live session.
- **Codex-only consumption:** `omo-codex/plugin/.mcp.json` declares it; `script/sync-lazycodex-marketplace.ts` copies `dist/` to `<plugin>/components/git-bash-mcp/dist/` and rewrites the `.mcp.json` path. Root `files` ships `packages/git-bash-mcp/dist`.
- **Temp-fd output capture** (`mkdtempSync` + `openSync` + `rmSync`) avoids Windows pipe-buffer deadlocks.
- **Timeout env order:** `OMO_CODEX_GIT_BASH_TIMEOUT_MS`, `OMO_CODEX_EXEC_COMMAND_TIMEOUT_MS`, `CODEX_EXEC_COMMAND_TIMEOUT_MS`, `EXEC_COMMAND_TIMEOUT_MS`, then 120 s.
