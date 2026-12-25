# src/features/btw-side/ - Side Conversations

A "btw" side conversation is a temporary session opened from the OpenCode TUI. It sees a bounded copy of the parent conversation and is deleted when it closes. The `tui-*` files run in the TUI process; `context-injector.ts` and `server-session-registry.ts` run in the server plugin process.

## Where to look

| Task | Location |
|------|----------|
| Controller state machine | `tui-controller.ts`, `tui-controller-types.ts` |
| Parent context and the boundary message | `context-injector.ts`, `parent-context-budget.ts` |
| Session identity | `metadata.ts` |
| Server-side tracking | `server-session-registry.ts` |
| Adopting an existing side session | `tui-adoption-guard.ts`, `tui-adoption-cache.ts`, `tui-parent-validator.ts` |
| Create, abort and delete calls | `tui-session-bridge.ts`, `tui-side-start.ts`, `tui-side-removal.ts` |
| Session picker | `tui-picker.ts`, `tui-picker-options.ts`, `tui-session-catalog.ts` |
| Keys, escape, prompt queue, command draft | `tui-keymap.ts`, `tui-escape-return.ts`, `tui-prompt-queue.ts`, `btw-command-draft.ts` |
| Registration | `tui-wiring.ts` |

## Invariants

- Never inject the full parent transcript. Parent context goes through `boundBtwParentContext`, which caps bytes and message count.
- A side session must not change the parent. The boundary message tells the model to treat parent messages as read-only, and `src/plugin/tool-execute-before.ts` blocks the tools in `BTW_DELEGATION_TOOLS` (delegation, and team tools that change state) in tracked side sessions.
- If the injector cannot tell whether a session is a side session, it throws and the request stops. Keep that failure fatal, because continuing would drop the isolation.
- Track server-side side sessions only in `server-session-registry.ts`. Other plugin code uses it to skip main-session tracking, OpenClaw and tmux handling.
- Async work in the controller captures `stateGeneration` and discards its result if the generation has changed.
- Create, abort and delete side sessions through the controller, which reaches the server through `tui-session-bridge.ts`. Calling the client directly skips the ownership and generation checks.
