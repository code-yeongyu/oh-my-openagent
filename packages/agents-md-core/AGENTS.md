# agents-md-core - AGENTS.md Context Injection (Core)

Given a file path, finds the `AGENTS.md` files above it, truncates and formats them as `[Directory Context: ...]` blocks, and appends them to a tool output once per session and directory. Only the OpenCode edition uses it: the `directory-agents-injector` and `hephaestus-agents-md-injector` hooks.

| Piece | File |
|-------|------|
| `processFilePathForAgentsInjection` (the orchestrator) | `src/injector.ts` |
| `formatAgentsMdContextBlock` | `src/formatter.ts` |
| `getSessionCache` | `src/injection-cache.ts` |
| `resolveFilePath` (internal, not exported) | `src/finder.ts` |

## Rules

- The walk-up itself belongs to `rules-engine` (`findAgentsMdUp`, `AgentsMdCache`); do not reimplement it here.
- `resolveFilePath` is a path-traversal guard. It canonicalizes with `realpathSync` and returns `null` for a path outside `rootDirectory`; keep both steps.
- The truncator and the storage are injected (`AgentsMdTruncator`, `AgentsMdInjectedPathsStorage`). This package never implements truncation policy or persistence.

Test with `bun test packages/agents-md-core/src/`.
