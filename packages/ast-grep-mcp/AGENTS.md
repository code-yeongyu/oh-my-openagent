# ast-grep-mcp - ast-grep stdio MCP

Stdio MCP server `ast_grep` (bin `omo-ast-grep`) with the tools `search`, `rewrite` and `scan` over the `sg` CLI. Bun builds it into one Node-targeted `dist/cli.js`, which only the Senpi plugin ships.

## WHERE TO LOOK

| Task | Location |
|------|----------|
| Add/modify a tool schema | `src/mcp.ts` (tool defs) + `src/tools/*.ts` |
| Finding `sg`, and downloading it on the first call | `src/sg-path.ts` |
| sg process invocation, timeouts | `src/sg-runner.ts` |
| Pattern validation hints; `force` bypasses the hard rejections | `src/pattern-hints.ts` |
| Match and diagnostic normalization | `src/normalize.ts` |
| Senpi plugin staging | `packages/omo-senpi/plugin/scripts/stage-ast-grep-mcp-runtime.mjs` (copies `dist/cli.js` to plugin `runtime/ast-grep-mcp/`) |

## CONVENTIONS

- Rewrite/scan apply is two-phase: bounded JSON preview first, then a separate `--update-all` pass; truncated previews are never applied.
- `rewrite` may only reference metavariables captured by the pattern; empty replacement deletes the match.
- Byte-counted limits: pattern 16 KiB, rewrite/inlineRules 64 KiB (UTF-8 bytes, not chars); runner caps: JSON record 1 MiB, stderr 64 KiB, MCP payload 4 MiB.
- Matches: `maxMatches` 1-500, default 50. Timeout: default and max 300000 ms.

## ANTI-PATTERNS

- Never combine JSON output and mutation in one `sg` invocation (sg cannot do both safely).
- No ambient `sgconfig.yml` discovery in `scan`: exactly one explicit rule source (`ruleFile` XOR `inlineRules`).
- Model-facing tool descriptions are verbatim contracts (`search`'s is marked `do not modify`); never reword them.
- `sg` CLI name is deprecated in favor of `ast-grep`; the runner still invokes `sg`, so do not churn the binary name.
