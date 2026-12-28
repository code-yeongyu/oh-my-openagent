# senpi-task

`@oh-my-opencode/senpi-task` owns durable task state, child runners, completion, steering and teams. The [Native task component](../omo-senpi/src/components/task/index.ts) registers this package's 4 task tools and 6 lead team tools, and registers `workflow` (over `src/dag/`) and `workpool` separately.

The [package manifest](package.json) marks `@code-yeongyu/senpi`, `@earendil-works/pi-tui` and `typebox` as optional peers. Keep pure state, store and schema code independent of a live Senpi import. Do not import `packages/omo-opencode` from here.

## Where to look

| Area | Path | Notes |
|------|------|-------|
| State machine | `src/state/` | Statuses, residency states, `TaskRecord` and `transitionTaskRecord`, which audits late and invalid transitions instead of applying them. |
| Store | `src/store/` | `createTaskRecordStore`, `resolveStateDir`, record locks, redaction. See "Task records on disk". |
| Runners | [`src/runners/`](src/runners/AGENTS.md) | In-process, child-process and host-session runners, and how the mode is chosen. |
| Manager | `src/manager/` | `createTaskManager`: runners, concurrency, names, depth policy, respawn, self-resume fence. |
| Lifecycle | [`src/lifecycle/`](src/lifecycle/AGENTS.md) | Residency admission, shutdown suspension, reconcile and revival, TTL deletion. |
| Isolation | `src/isolation/` | Checkout isolation over `@oh-my-opencode/isolation-core`, consumed as an injected port. |
| Completion | `src/completion/` | Exactly-once parent notifications. See "Completion notifications". |
| Steering | `src/steering/` | Send, interrupt and cancel; caller scoping in `scope-resolver.ts`. |
| Team | [`src/team/`](src/team/AGENTS.md) | Team registry, durable mailboxes, lead and member pollers. |
| DAG | [`src/dag/`](src/dag/AGENTS.md) | Dependency-frontier workflow engine, package subpath `./dag`. |
| Tools | `src/tools/` | [`task/`](src/tools/task/AGENTS.md), `control/` (`task_send`, `task_cancel`), `output/` (`task_output`), `team/` (lead tools). |
| Agents | [`src/agents/`](src/agents/AGENTS.md) | Builtin agents, agent model resolution, plan gating. |
| Categories | [`src/category/`](src/category/AGENTS.md) | Builtin category tables, model gates, fallback chains. |
| Chaos benches | `src/__adversarial__/` | Seeded interleaving tests of the notification, slot and revival invariants. |

Public exports are in `src/index.ts`; subpath exports are in `package.json`.

## Task records on disk

- The default state directory is `<agent dir>/projects/<folder>-<path hash>/senpi-task`. A project that already has `<project_dir>/.omo/senpi-task` keeps it, and `task.state_dir` overrides both.
- Read status through `createTaskRecordStore`, never by reading the JSON file directly. When Windows holds `<id>.json`, a prelaunch failure is published as `<id>.json.spawn-failed`. Store readers give that sidecar precedence, while a direct reader can see the stale main record indefinitely.
- Windows rename retries block the thread synchronously for up to 1,270 ms per write. Several held records plus queued lock holders can stall the main thread for tens of seconds during a large fan-out.
- A failed temporary-file cleanup is logged and never masks the write error.

## Task tools

- `task` only spawns. Steering, revival of a finished resident child, team messages and shutdown approval go through `task_send`. Child output and status peeks go through `task_output`.
- `task_cancel` and `task_send` resolve an id or name only among the caller's tasks, meaning those whose parent or root session is the caller. A task outside that scope, or a tool call without a caller session, answers exactly as a missing id does, and nothing is touched.
- `task_send` takes `all_scope`, which tries the caller's own task first and then every session. `task_cancel` has no `all_scope`.
- The engine's own cancels (DAG, workpools, teams, eval handles, run pause, a spawn's abort) pass no caller and resolve any task.
- A child waiting to launch or suspended mid-run is not lost to `task_send`: the message is queued in `pending_steering`, or a parked host session is reopened to receive it.

## Completion notifications

- Only externally caused ends notify the parent: `completed`, `error`, `lost`, and an `interrupted` run that carries an `interrupt_cause`. A cancel or interrupt the parent requested returns in its tool result and never pushes.
- Delivery to an idle or streaming parent is unconditional. No setting may suppress, delay or split it. The omo-senpi coordinator batches every notification ready in one window into one injection, steered in at the next tool-call boundary.
- While the parent is compacting, switching or shutting down, completions are buffered until it settles.
- `ParentNotifier.enqueue` returning means queued, not delivered, although `notified_epoch` is persisted at that point. Report a flush that failed or was dropped through `recordDeliveryFailure`; it rolls the epoch back, and without it no path ever redelivers that completion.
- `reconcileUnnotifiedNotifications` redelivers on session start whatever the resumed session is still owed. The dedupe identity is `(task_id, run_epoch)`.
- Notification bookkeeping patches only the epochs through a conditional `store.mutate`, so it cannot overwrite a concurrent residency or `host_pid` claim.

## Isolation

- An isolated spawn that cannot get its clone is refused as `isolation_unavailable`. It must never fall back to running against the real tree.
- The manager takes the port as `TaskManagerOptions.isolation`; the lifecycle takes `isolation` plus `isolationProbe`. Wiring that supplies neither refuses every isolated spawn.
- Clones live under `<omo home>/wt`. `salvage.ts` handles crash salvage and the sweep.
- A child whose clone is already settled and reclaimed is never respawned (`isolated_not_revivable`).

## QA

```sh
bun check --no-script --all -p packages/senpi-task/tsconfig.json
bun test packages/senpi-task
```

- Rerun one chaos seed with `SEED=<label> bun test packages/senpi-task/src/__adversarial__/chaos-bench.test.ts`. The invariants it asserts are listed at the top of that file.
- `packages/senpi-task/scripts/manual-*.ts` are standalone QA scripts that write a disposable fixture tree and never touch repository state. For example: `bun packages/senpi-task/scripts/manual-qa.ts <evidence-dir>`.
- Live end-to-end proof runs through the `omo-senpi` drivers, not this package. `packages/omo-senpi/scripts/qa/task-e2e.mjs` covers single and batch delegation; `team-e2e.mjs` covers team delivery, reservation reclaim and restart deduplication. See [`packages/omo-senpi/AGENTS.md`](../omo-senpi/AGENTS.md).
