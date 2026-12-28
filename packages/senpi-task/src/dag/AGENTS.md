# dag: dependency-frontier workflow engine

The engine compiles node definitions into a graph, starts each node once every node it depends on has completed and a resident slot is free, journals every boundary transition to a filesystem WAL, and recovers runs after a crash. The public surface is `index.ts` (package subpath `./dag`). The consumer is the omo-senpi task component (`dag-runtime.ts`, `dag-tool.ts`, `dag-rpc-bridge.ts`).

## Where to look

| Path | Purpose |
|------|---------|
| `types.ts`, `event-types.ts` | Run and node states, route union, settings defaults, the boundary event list. |
| `graph.ts`, `fingerprint.ts` | `compileDag` (ordering, cycle detection, waves) and definition fingerprints. |
| `events.ts`, `paused-events.ts` | Pure builders for lifecycle events and for the controls of a user-stopped run. |
| `journal.ts`, `store.ts` | Sequenced append plus checkpoint projection; WAL files, locks, retention under `<stateDir>/dag/`. |
| `manager.ts` | Start, amend, replay and fingerprint-keyed run reuse. |
| `scheduler.ts`, `scheduler-*.ts` | Admission, attachment, folding, skip cascade, cancellation. |
| `run-acquisition.ts`, `run-reservations.ts`, `run-lease.ts` | How this host takes a run, and who holds one. |
| `node-retry.ts`, `node-send.ts`, `node-send-revive.ts` | Node-scoped retry, steer and revive. |
| `recovery.ts`, `recovery-*.ts`, `child-backing.ts` | Claiming and reconciling runs left by a dead or draining host. |
| `child-gate.ts`, `owned-attempt.ts`, `owner-resume-fence.ts`, `run-children-stop.ts`, `outstanding-stop.ts` | Which children may run, and how they are stopped. |
| `infrastructure-retry.ts` | Automatic retry of typed infrastructure failures only. |
| `skills.ts`, `results.ts` | Creation-time prompt snapshot; persisted node results. |

Most of these files open with a comment that states their full rule. Read it before changing the file.

## Definitions and events

- Reuse keys on the submitted definition, canonicalized. Never fold skill content, skill digests or effective prompts into a definition fingerprint, or reuse breaks whenever a skill changes.
- A node targets a category or an agent, never both. `model` is allowed only with a custom agent.
- Compiled waves are labels for events and rendering. They never gate execution.
- Never put activity events, or the journal's sequence and lane metadata, into boundary builders. The journal assigns sequence numbers, and live telemetry uses the separate unsequenced `omo.dag.activity` channel.
- An older build's replay throws on an unknown event type. `held-trigger.ts` shows how to carry new data on the existing `dag.diagnostic.added` event instead.
- A missing skill never fails a run; it becomes a `missing_skill` diagnostic. A resumed run reads the skills captured at creation, never the current `SKILL.md`.
- Wait surfaces resolve for failed and cancelled runs. Callers inspect `DagRunResult`.

## Admission

- The resident cap is session-wide, so another run, team or task can hold every slot. A denied node parks as `scheduled` and waits for any slot in the session to free, not only this run's own children (#8396).
- Only a denial that names no resident fails the node. A lease denial is probed again at once.
- One batch stays open while any start is in flight. Handle each start as it returns, and keep denials in admission order (#10057).
- After the batch's first processing error, launch and handle nothing more, drain the starts still in flight, then reject the run with that error.
- Skip dependents of a failed node only when nothing is attached. The failed node can still be revived by `send` while siblings run, and an eager skip would strand its dependents.

## Taking and holding a run (#15125)

- Every entry that schedules or mutates a run goes through `acquireDagRun`, with exactly one predicate from `dagRunEligibility`. It decides on the fresh checkpoint under the run lock and returns the exact record acquired. Write from that record; an earlier read is only ever a fast refusal.
- `runHolder` is the one answer to who holds a run: the lease, else the previous holder, else the live foreign owner of a node's current child. A child's owner is matched by process start as well as pid (#12077), so a reused pid holds nothing.
- The lease leaves the record only in the write that ends this host's holding (`leaseAfterEvent`). A scheduler that is merely retired keeps it.
- An amendment of a paused run is refused while another live process holds it. Keep liveness probes out of the reducers, so replay stays deterministic.
- An acquisition releases only a reservation it created itself, never one its caller passed in.
- Every write to a run the user stopped goes through `appendWhileStopped` (`paused-controls.ts`), which re-checks at the write that the same Stop still applies and no other process holds the run. Automatic recovery never claims a user-stopped run, and a user Resume claims only the exact Stop it names (`pauseSeq`).
- A send is decided once, on one fresh record. A send to a user-stopped run is stored as guidance and reaches no child. If a send took the lease and then did not revive, it gives back exactly that lease. Once the task manager has answered `revived`, the revive watcher owns the end of the lease.
- Arm the revive watcher before any write that can fail. Its fold must wait for the run's reservation, so it cannot land in the middle of another send.

## Recovery

- Recovery never awaits a child that is still running. It hands the child to the scheduler and journals `dag.run.resumed` at once. Otherwise the run stays paused, and every retry or amend is refused, for as long as the slowest child runs.
- The order is fixed: stop stale children across the run, then resolve each node's task, then decide what backs a non-terminal one. `childBacking` answers `live`, `revival_pending` (#15150) or `orphaned` (#8657).
- A node waiting for its child's revival ends only when the lifecycle ends that obligation. It has no timer or deadline of its own. After its first decision, a waiter must await an event before it decides again.
- Key recovery on the persisted `execAttempt`, never on the display attempt, which reattaching bumps. After `dag.node.retried` the checkpoint still names the previous attempt's task, and that task must not be folded or attached.
- `TaskRecord.started_at` is written before a runner is invoked. Only a `scheduled` node whose lost task lacks that stamp is started again, up to `MAX_RECOVERY_READMISSIONS`. Stamped lost work folds as `task_lost`, because it may have run. A respawn keeps an existing stamp. Mark a task lost from the current stored record under its lock, never from a copy read before the respawn; the copy can lack the stamp.
- A `live_lease` skip is not final for the session's own run. The host that paused it is usually still draining, so watch the reported holder with `createDagLeaseWatch` and claim again when it is gone.
- Never probe our own pid for lease liveness; that answer is always true. For `holderPid === hostPid` ask `isRunHeldInProcess`, and never arm a watch on our own pid (#8006).
- Never leave a run `running` with no scheduler. A scheduler that finds active nodes whose children it does not hold parks the run as paused. Never build a fresh scheduler over a `running` run this host does not hold; only recovery claims it.
- Never resume an old scheduler instance, because its latches are single-shot. A re-entry also drops `preAttachedTasks`, since attaching a settled task again would fold its outcome twice.

## Children: one gate and one stop (#11381)

`child-gate.ts` answers whether a child may start, revive, attach or fold, with three rules:

1. No child of the run is live outside a current claim.
2. A settled run owes no stop.
3. The task in hand belongs to its node's current attempt.

- Every entry point calls the gate instead of re-deriving part of it, and asks it on the record it decided ownership from.
- Keep the two liveness questions apart. `runHolder` says which process holds the run. `isLiveOwnedTask` says which tasks are live, and it counts a refused turn whose stop is not confirmed.
- The fence stops only superseded claims. It must never stop a node's current child, including one still waiting for its revival.
- A node never starts beside a stale child that survived its stop. It fails with the retryable `stale_attempt_alive`.
- Run cancel stops every live child through `stopRunChildren` until none is left, and fails with `DagRunChildrenLiveError` while one stays live. Stop the children before journaling the run as cancelled. Parking after repeated scheduler failure and cancelling a settled run use the same drain. A node whose child did not stop stays active; it is not marked failed.
- A cancel never waits for a revive to fold, because that fold waits for the cancel's reservation.
- A settled run that still owns a live child reports `outstandingStop`. Send, retry and re-entry refuse it with `run_still_active`; amend validates first, then drains.

## Children that wake on their own

- `selfResumeVerdict` (`owner-resume-fence.ts`) is the single decision about a settled child that starts a turn by itself. The manager's fence and the scheduler both ask it, so no allowed turn goes unfollowed and no refused turn reopens a node.
- `retire` ends the child: its claim is superseded or removed, or the run is cancelled or cancelling. An explicit send to it is refused as `not_continuable` before the child is touched, even while that child is still live.
- `hold` stops only the unsolicited turn, for a current claim of a completed, failed or user-stopped run. The child stays resident and can still be revived by `send`.
- Never announce a turn that an explicit send started as self-started. The send's own watcher already follows it.
- A run paused for a shutdown allows the turn, and the next holder follows it.
- A refused turn counts as live until the runner confirms the stop (`manager/refused-stops.ts`). That marker is in memory, so a new process does not re-fence a host-session turn that outlived the old one.

## Files that disappear

- A deleted `<stateDir>/dag/*` directory reads as empty through `readDagDirectory` and is recreated by the next write. It must never surface as ENOENT from list, retention or recovery.
- In the omo-senpi RPC bridge, a store read fault on a timer path means "nothing to publish". A throw there is an `uncaughtException` that ends the session.

## QA

```sh
bun test packages/senpi-task/src/dag
bun test packages/senpi-task/src/dag/scheduler.test.ts
```

A slow test file needs its own `setDefaultTimeout`. Bun honors the preload's value only for the first test file of a run.
