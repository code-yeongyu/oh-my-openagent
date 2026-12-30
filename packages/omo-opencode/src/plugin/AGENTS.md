# src/plugin/ - OpenCode Handlers and Hook Composition

`src/plugin-interface.ts` wires these handlers into OpenCode. The two compaction handlers in `session-compacting.ts` are wired in `src/testing/create-plugin-module.ts`.

## Handlers

| File | OpenCode hook | Notes |
|------|---------------|-------|
| `chat-message.ts` | `chat.message` | First-message variant, keyword detection, goal start |
| `chat-params.ts` | `chat.params` | Applies stored session params and drops settings the model does not support |
| `chat-headers.ts` | `chat.headers` | Copilot initiator header |
| `command-execute-before.ts` | `command.execute.before` | `/goal`, `/stop-continuation`, `/ulw-execute`, `/omo-mcp-env-grant` |
| `event.ts` and `event-*.ts` | `event` | Session lifecycle, model fallback, OpenClaw, team, tmux and monitor events |
| `messages-transform.ts` | `experimental.chat.messages.transform` | Context injectors, then the assistant-prefill repair |
| `system-transform.ts` | `experimental.chat.system.transform` | Rebuilds model-specific prompts for the runtime model; restores ultrawork guidance |
| `tool-definition.ts` | `tool.definition` | Tool description overrides |
| `tool-execute-before.ts`, `tool-execute-after.ts` | `tool.execute.before`, `tool.execute.after` | Guards and argument rewrites; output processing |
| `tool-registry.ts` and `tool-registry-*.ts` | `tool` | Tool assembly |

The `config` hook is `managers.configHandler` from [`plugin-handlers/`](../plugin-handlers/AGENTS.md), followed by a prompt rewrite in `plugin-interface.ts`.

`hooks/create-*-hooks.ts` builds each tier. A disabled hook is `null`, so every handler calls hooks with optional chaining.

## Error handling differs by handler

- `event.ts` runs each hook through `runEventHookSafely`, so one failure does not stop the others.
- `messages-transform.ts` isolates each hook except `btwSideContextInjector`. That one is fatal on purpose, because a side conversation must not run without its isolation boundary.
- `tool-execute-before.ts` lets errors propagate. Guards block a tool by throwing, so do not wrap them in a catch.
- `tool-execute-after.ts` has one try/catch around the whole sequence. A hook that throws skips every hook after it.
- `safeCreateHook` protects only hook construction, not hook calls.

## Rules

- Register a new hook in its tier file and in the handler that calls it. Being in the tier object does nothing by itself.
- `chat.params` in `plugin-interface.ts` checks the provider allowlist first and rejects a disallowed dispatch. Keep that check before any other work.
- Idle events can arrive twice, as `session.idle` and as an idle `session.status`. `event.ts` deduplicates them within 500 ms, so handle idle through its dispatch path.
- Conditional tools are gated in `tool-registry-core-tools.ts` (`look_at`, goal tools), `tool-registry-gated-tools.ts` (monitor, task system, hashline) and `tool-registry-team-tools.ts`. LSP tools come from the built-in MCP server, not from this registry.
- `experimental.max_tools` removes tools in `LOW_PRIORITY_TOOL_ORDER`, then any remaining tool alphabetically. Add a new tool to that list if it should be dropped early.
