# task component

Senpi adapter for the `@oh-my-opencode/senpi-task` engine: task, team, `workflow` and `workpool` tools, RPC bridges, status rows and session lifecycle wiring. The state machine, runners and DAG scheduler live in `packages/senpi-task`; this directory only composes them against the ExtensionAPI.

See `packages/senpi-task/AGENTS.md` for the engine and `packages/senpi-task/src/dag/AGENTS.md` for the DAG rules.

## Where to look

| Path | Purpose |
|------|---------|
| `index.ts` | Component factory, tool registration and `wireDagLifecycle`. |
| `engine*.ts` | `composeTaskEngine`: manager, store chain, runners, host wiring and run pause. |
| `planner*.ts` / `live-config-provider.ts` | Child target and model resolution over the live registry and config. |
| `delegated-provider-gate.ts` | Holds every provider request of a task child to `task.allowedProviders`. |
| `event-bridge.ts` | Session-start recovery and `session_shutdown` suspension. |
| `dag-runtime*.ts` / `dag-scheduler-*.ts` / `dag-recovery-sweeps.ts` | DAG composition root, scheduler registry, recovery and shutdown pause. |
| `dag-run-cancel.ts` / `dag-run-pause-source.ts` / `dag-paused-cancel.ts` | Cancel, the user's Stop and Resume, and node cancel. |
| `dag-tool*.ts` / `dag-commands.ts` | The `workflow` tool and the read-only `/dag` commands. |
| `dag-rpc-*.ts` / `task-rpc-*.ts` / `model-routing-*.ts` | RPC surfaces for the desktop app and other clients. |
| `workpool-*.ts` | The `workpool` tool and its pause source. |
| `team-service*.ts` / `lead-poller-lifecycle.ts` / `member-liveness.ts` | Lead-side team operations, mailbox polling and member death notices. |
| `skill-invocation-*.ts` | Evidence behind the plan-consultant and plan-reviewer gate. |
| `completion-bridge.ts` / `parent-notifier.ts` / `session-transition-bridge.ts` | Completion delivery to the parent. |
| `resumption-channel-emitter.ts` / `dag-wake*.ts` | `wake_source_state` snapshots and DAG wake messages. |
| `terminal-observers.ts` / `store-status-edge.ts` | Process-shared ledger of terminal task edges, read by telemetry. |
| `shard-*.ts` / `host-*.ts` | Which task host runs this session's `process` children, crash accounting and pre-warming. |
| `status-*.ts` / `dag-status-*.ts` / `job-widget-*.ts` | Footer, widget rows and senpi job widgets. |

## Registration

- `registerDelegatedProviderGate` comes before every early return. A DAG child, a team member and a session with the engine turned off are still held to `task.allowedProviders`, and the list is read from the config files at each request.
- DAG children and team members then register nothing else here. The scoped member extension lives in `senpi-task`.
- The LSP process sweep runs before the `--no-omo-task` flag and the capability gate.
- Anchor config and state to `pi.cwd`. One host process serves many sessions, so `process.cwd()` is only a fallback for hosts that do not report a cwd.
- Exactly one isolation runtime is built per engine and shared by the lifecycle and the manager. Without it every `isolated: true` spawn is refused as `isolation_unavailable`.
- The planner tries a known agent name first, then an explicit model, then a category. A `subagent_type` that names no agent is an error and never falls through to a category, and a missing registry fails closed.
- `TASK_CHILD_UI_ONLY_TOOL_NAMES` holds the parent-UI question tools. Do not add memory to it; process and in-process children share the memory surface on purpose.

## Session lifecycle

- `wireHostPrewarm` registers before the event bridge, so a revived child's host boots while the reconcile runs.
- Session admission waits only for the run-pause restore. The recovery chain runs in the background, in this order: reconcile, run-pause reconcile, member liveness, resumption channels, team mailbox, undelivered completions, TTL cleanup, lead poll. Do not reorder it: each step relies on the one before.
- DAG attach and workpools wait for the reconcile gate. The gate settles even when the reconcile fails, so neither is stranded (#11335).
- A session's first real turn waits for the DAG attach, so attach returns once each recovered run is installed and never waits for a run to finish. The DAG bridge attaches after recovery, because clients read a missing or paused run as finished.
- On `session_shutdown` the DAG runtime pauses and detaches before task children are suspended, and it is disposed after them.
- `session_before_switch` can be vetoed, so it must not detach or suspend DAG work.
- `/reload` is vetoed while a resident child is running or a DAG run is in flight.
- Keep the terminal-observer ledger on `globalThis`. A session switch re-evaluates this bundle, and a module-scope ledger would orphan its subscribers. An observer that throws must not reach the store write or the other observers.
- Buffered completions are released only by `session-transition-bridge.ts`.
- A queued completion is not a delivered one. A refused or dropped delivery must reach `recordDeliveryFailure`, which rolls the notified epoch back so the next session start redelivers it.

## DAG run ownership (#15125)

- One manager and store graph feeds the tool, scheduler, RPC bridge, TUI and wake emitter. A second graph splits live runs into isolated islands.
- A scheduler holds its run's durable lease from before its first admission until the write that ends its holding.
- `ensureScheduled` builds a scheduler only for a run this runtime already holds or one still `pending`. A `running` run it does not hold belongs to recovery, which claims it by its lease.
- One in-process reservation per run covers recovery, controls, cancel, Stop, shutdown and the revive fold. Hold it for the whole operation and decide on the record read after you get it.
- Retry, send, amend, guide and node cancel refuse a reserved run with the retryable `run_busy`. Cancel, Stop, shutdown and guidance dispatch wait for the reservation instead.
- Cancel stops every child the run owns through the one drain (`stopRunChildren`) before it journals the run cancelled. A settled run is only drained and keeps its status. A run held by another live process is refused as `run_not_owned`.
- A holder pid equal to this process's own pid is judged by the scheduler registry, never by signal 0, so a session reopened in the same host can claim its paused runs (#8006). Never arm a lease watch on the own pid.
- Stop never takes a lease. It writes nothing to a run that another live process is scheduling and logs a warning that names the holder.
- When a scheduler fails, the run goes to recovery once. A repeated failure parks it as `scheduler_failed`. A child that is still live keeps its node active.
- `resume` is refused from the model; only the user resumes a run they stopped.

## Teams and the plan gate

- The team lead is always the current session; there is no model-supplied override. A run id owned by another session is rejected, never answered with empty data.
- Suspended members (`persisted_only`, `rpc_detached`) are not dead. Liveness paths skip them.
- The plan gate keeps three evidence channels apart by trust: skill invocations, user requests with injected blocks stripped, and `.omo/plans/*.md` touches. Input from an extension never arms the user-request channel.
- A shutdown for `reload`, `new`, `resume` or `fork` hands the session's evidence to the next extension generation. `quit` drops it, and a forked child inherits nothing.
- When a restored session's branch is replayed, only entries whose own `inputSource` is `interactive` or `rpc` arm the user-request channel.

## Task hosts

- A session's `process` children run on one host per session tree. A session opened inside a host reuses its tree's `shard_key` and may only attach; any other session derives the key from its own session id. Read the identity at every call, because the session id changes on `/new`.
- `OMO_RPC_SOCKET*` never routes children.
- Host crash events are diagnostic logs. A child whose recovery is exhausted reports through the normal completion notifier, exactly once.
- `task.host_shard_prewarm` defaults to `intent`, so a session that never delegates boots no host (#15558). Only the root of a session tree warms its own host, and never with `default_execution_mode: "in-process"`. Separately, the hosts of suspended children that the reconcile will revive are warmed at `session_start` whatever that setting says, except the session's own endpoint. Both are fire-and-forget and POSIX only.

## Conventions

- Consume senpi through locally declared structural slices, not concrete senpi types. Call optional ExtensionAPI members with `?.`; a missing required capability is one warning and a skip.
- Parse and bound RPC input in `task-rpc-codec.ts` before it reaches the manager.
- Progress-driven task snapshots coalesce on a short trailing edge; `attach` and `sync` emit at once.
- Keep `omo.dag.event` a sequenced ledger. Viewers dedupe on `seq`, so unsequenced payloads belong on the heartbeat, activity or snapshot channel.
- Engine behavior (state machine, runners, scheduling, completion invariants) belongs in `packages/senpi-task`.

```bash
bun test packages/omo-senpi/src/components/task
SENPI_BIN="$(command -v senpi)" node packages/omo-senpi/scripts/qa/task-e2e.mjs
```
