# runners: how a task child executes

| Runner | Path | Child |
|--------|------|-------|
| `InProcessRunner` | `in-process.ts`, `in-process/` | A session in the parent process that shares the parent's tool closures. |
| `RpcProcessRunner` | `rpc-process.ts`, `rpc/` | Its own Senpi process, driven over JSON-RPC. |
| `RpcHostRunner` | `rpc-host.ts`, `rpc-host/` | A session inside the parent session tree's engine host. |

## Choosing the mode

- `resolveExecutionMode` (`src/manager/execution-mode.ts`) takes the task spec first, then the agent override, then `task.default_execution_mode`, which defaults to `auto`. Unresolved `auto` reads as in-process.
- `task.process_runner` decides which runner a `process` child gets: `host` (the default) or `child-process`.
- `auto` selects process mode only with the `host` runner, off Windows, when the host reports `session_context` plus `handoff_admission` or the older `generation_handoff`.
- The `auto` answer is settled once per parent session. A failed speculative warm does not settle it. If the store index refuses admission, that one spawn goes to the host runner so the failure is reported, and nothing is settled.
- Read-only curated agents always run in-process. Team members always run in process mode, because the member extension and its inbox poller live inside the child.

## Rules shared by all runners

- A completed turn is held while the engine reports the child's own async work as pending (`async-work-hold.ts`, #10487). The turn that work wakes supplies the answer.
- `async_work_pending` is concluded only after `WAKE_DELIVERY_GRACE_MS` of consecutive drained and idle confirmations. Senpi drops a finished monitor from its lifecycle before its coalescing window delivers the wake.
- `ChildSpec.completion` defaults to `final-text`. Use `turn` for children that only call tools.
- In-process and child-process transcripts live under `<stateDir>/children/<taskId>/sessions/`, so a clean quit and a crash recover the same way.

## In-process children

- `in-process/shared-tool-filter.ts` decides which parent tools a child sees. `workflow` and every `team_*` tool are always removed. The `task*` and `workpool*` tools are kept for ordinary children and removed for DAG-owned ones.
- `uiOnlyToolNames` drops parent-only tools; omo-senpi passes the memory tools there.
- A child started by the manager reads the `AGENTS.md` files a session started in its folder reads (`in-process/child-context-files.ts`). An isolated child takes the folders above the repository from the original checkout. Internal workers with their own `systemPrompt` leave `ChildSpec.contextFiles` unset and read none.
- `CHILD_DIRECT_EXPOSURE_TOOL_NAMES` changes a tool from `exposure: "search"` to `"direct"`, because children have no `tool_search` builtin.
- A cancel ends a turn held on the child's own async work in the same call (`in-process/async-work-turn.ts`). A wake turn already running is aborted and its session destroyed (#15191). Do not make a cancel wait for the wake.

## Host sessions

- There is one host per session tree, at the socket `shard-socket.ts` derives from the root session id. A child opened inside a host attaches its own children to that same host and never ensures it.
- A revived or reattached child opens only on the socket its record names, never on a re-derived one.
- `OMO_RPC_SOCKET*` never routes children. `resolveTaskHostSocket` serves the operator commands and thread tools only.
- `ensureTaskDaemon` (`rpc-host/daemon.ts`) probes, asks the engine's `decideHostAction`, and starts or refuses. It never signals, replaces or takes over a host.
- `plugin/daemon-launch-spec.json` is the only source of the host's launch arguments, and a group- or world-writable spec is refused.
- Falling back to a child process is allowed only where `HostUnavailableError.fallbackAllowed` is true: Windows, a machine without Bun, or a capability or profile the host lacks. An unreachable, busy or failed host is reported, never routed around.

Operator commands are documented in `docs/reference/omo-daemon.md`.
