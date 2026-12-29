# utils - Shared Utilities (Core)

Harness-neutral TypeScript used by every adapter and most Core packages. Look here before writing a new helper.

## CATEGORY MAP

| Group | Key Files | Role |
|-------|-----------|------|
| **Home paths** | `home-directory.ts` | `userHomeDir()`, `omoHomeDir()` (see the rule below) |
| **Deep Merge** | `deep-merge.ts` | `deepMerge()`: recursive, prototype-pollution safe (`__proto__`/`constructor`/`prototype` filtered), max depth 50 |
| **Frontmatter** | `frontmatter.ts` | `parseFrontmatter()`: default YAML (`js-yaml` JSON_SCHEMA) + rule-mode parser with multiline glob arrays |
| **File Utils** | `file-utils.ts`, `atomic-write.ts`, `xdg-data-dir.ts` | Symlink resolution, atomic writes with tolerant fsync, XDG data dir with tmp fallback |
| **Runtime Shims** | `runtime/spawn.ts`, `runtime/which.ts`, `runtime/file.ts` | `spawn()` / `spawnSync()`: prefers `Bun.spawn`, falls back to Node `child_process`; unified `SpawnedProcess` interface |
| **Prompt Gate** | `prompt-async-gate.ts` + `prompt-async-gate/*.ts` | `dispatchInternalPrompt()`: reservation + queue + semantic dedupe + live-route fallback; the mandated gate for all internal `session.prompt` calls |
| **Git Worktree** | `git-worktree/*.ts` | Porcelain status parser, diff stat collection, `formatFileChanges()` |
| **Migration** | `migration.ts`, `migration/*.ts` | Agent-name, hook-name, model-version, agent-category migration maps; `migrateConfigFile()` |
| **Command Exec** | `command-executor/execute-command.ts`, `execute-hook-command.ts` | `executeCommand()` via `node:child_process` `exec`; stderr inlined in return string |
| **Ast-grep** | `ast-grep/*.ts` | sg binary provisioning: pinned manifest, resolver/cache, install script; `provisionSgBinary()` |
| **Process Sweep** | `process-sweep/*.ts` | Family-based orphan cleanup: LSP daemon proxy/version sweeps, ownership attestation |
| **Process Tree** | `process-tree.ts`, `process-tree-termination.ts`, `process-stream-reader.ts` | Process tree enumeration/termination, stream reading |
| **Logging** | `logging/*.ts` | Buffered logger (flush/rotation) + product identity |
| **Zip Listing** | `zip-entry-listing/*.ts` | tar / zipinfo / Python / PowerShell adapters + symlink target reading |
| **Ports** | `port-utils.ts` | `findAvailablePort()`, `DEFAULT_SERVER_PORT` |
| **Misc** | `snake-case.ts`, `jsonc-parser.ts`, `record-type-guard.ts`, `logger.ts` | Key transformation, safe JSONC parse, type guards, injectable shared logger stub |

## NOTES

- **Home paths:** production code resolves the user's home through `userHomeDir()` and everything under `~/.omo` through `omoHomeDir()`, never `os.homedir()` or `join(home, ".omo")`. Bun's `os.homedir()` ignores a later change of `HOME` (#15526), and `OMO_HOME` relocates the omo home (#17049). `script/home-directory-guard.test.ts` and `script/omo-home-guard.test.ts` enforce both.
- **Dependencies:** `js-yaml` and `jsonc-parser` from npm; `model-core` and `omo-config-core` from the workspace.
- **Exports:** a file used through a subpath import needs its own entry in `package.json` `exports`.
- **Runtime portability:** `runtime/spawn.ts` wraps both Bun and Node APIs so downstream packages can run under Electron-hosted OpenCode.
- **Side effects:** `package.json` `sideEffects` pins `src/prompt-async-gate/queue.ts`; tree-shaking must keep the queue module.
- **Process-sweep invariant:** the LSP daemon *server* shape (`cli.js daemon`, no `mcp`) is never a proxy candidate; only the proxy shape is swept (`process-sweep/lsp-proxy-family.ts`, pinned by tests).
- **Prompt-async-gate is critical infrastructure:** every internal prompt dispatch across the plugin must route through `dispatchInternalPrompt()` to prevent duplicate injections and race conditions. See the root [`AGENTS.md`](../../AGENTS.md) "Internal message injection is dangerous" section.
