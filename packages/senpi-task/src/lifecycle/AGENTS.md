# lifecycle: suspension, revival and deletion of task children

`createTaskLifecycle` (`create.ts`) admits children to resident slots, suspends them when their parent session shuts down, revives them when it resumes, and deletes expired records.

## Shutdown (`shutdown.ts`)

- A shutdown suspends children instead of destroying them. Live handles are still torn down or detached, but the record survives as `persisted_only` (in-process) or `rpc_detached` (process), with its status, epoch and run stats intact.
- The scan covers registry handles and this session's `pending` records. A queued child has no handle and no session file, so a handle-only scan would strand it.
- The registry forgets the handle before the abort. Otherwise the aborted turn could write a `cancelled` or `error` terminal onto the suspended record.
- A deliberately stopped child (`killed === true`, or status `cancelled` or `lost`) goes through the destruction port and never revives. `killed` is a durable fact, independent of status.
- `task.resume_children: false` destroys local children instead. A host-session child still only detaches, because its turn belongs to the host.

## Reconcile on session start (`reconcile.ts`, `reconcile-revival.ts`)

- `reconcileOnSessionStart(parentSessionId)` revives only that session's children. Called with `undefined` it runs only the legacy crash sweep.
- Ownership is checked before status, residency or mode. Never mutate a record that a live foreign process owns, or that a sibling session in this same process owns.
- Orphaned `resident` records already occupy a slot, so they are reclaimed outside the capacity gate by a compare-and-swap on the expected owner.
- Suspended records need a new slot. They are admitted as one batch under the session admission lease: non-terminal first, then most recently updated, then by `task_id`, up to `residency_max_children`.
- Records that do not fit stay suspended as `deferred/capacity`. They are never evicted and never lost. The full list of deferral reasons is `ReconcileDeferredReason` in `types.ts`.
- A retryable respawn failure rolls the claim back to the prior suspended residency and defers. An unrecoverable one disposes a terminal record, keeping its result, or marks a non-terminal one `lost`.
- Keep the startup order: reconcile records, salvage isolated work, then sweep clones. Sweeping first deletes work nobody has reviewed.

## Admission lease (`admission-lease.ts`)

- The lease is a renewable owner-token file, `<stateDir>/locks/session-<parentSessionId>.lock`. The token fences a displaced holder, so check `isOwner()` before every mutation inside the critical section.
- Take over a stale lease only by a compare-and-swap that re-checks both token and staleness. Never delete the file and recreate it.
- Keep only record reads and `store.mutate` claims inside the lease. All respawn I/O runs after release.
- A timed-out acquisition defers the batch as `lock_contended`; it does not fail session start.

## Respawn rules

- A terminal record without a transcript is disposed, never relaunched.
- A non-terminal record without a session file relaunches from its persisted prompt. Senpi writes no JSONL before the first assistant message, so no work runs twice. Without a v1 spawn spec it cannot be rebuilt.
- `SpawnSpecV1` holds plain launch data only: never tools, auth or registries. The legacy spec's persisted `extensions` and `member_env` are untrusted launch inputs and are discarded.
- An in-process child resumes only on its exact persisted provider and model. Otherwise it defers as `model_unavailable`; never substitute another model.
- Suspension does not bump `run_epoch`. Reattaching a non-terminal child bumps it once, and reattaching a terminal one never does.
- An orphaned child-process record with a live pid is terminated and proven dead before its replacement starts.
- Only a child interrupted mid-turn gets the continuation nudge. `manager/interrupted-turn.ts` decides from the last conversation record in the transcript, skipping the engine's bookkeeping rows. A record larger than the first read window must still be read whole, and a terminal record never gets the nudge.

## Live-parent recovery (`live-parent-recovery.ts`, `revival-pending.ts`)

- A child that session start deferred is still owed a revival. Live-parent recovery persists `recovery_deadline_at` on first sight, retries until then, makes one final attempt past the deadline, and then ends the child `suspended_unresumable`. A permanent refusal ends it at once.
- The deadline is not renewed by a restart or a retry, except while the child's run is stopped by the user.
- `TaskLifecycle.pendingRevivals` is the one end condition that workflow recovery follows (#15150). It is read-only, and callers must not keep their own copy of the deadline. It checks ownership before session state: a child this session does not own answers `none`, never `stopped`.

## TTL deletion (`ttl.ts`)

- Inside the record lock, a sweep re-checks retention and renames the record to `<taskId>.json.expunging`. No revival can claim it from then on.
- The child is ended before any file is deleted. A close that is not confirmed restores the record, because it is the only pointer to a session that may still be open.
- Each tombstone names the sweep attempt that owns it. Another sweep takes it over only once that attempt's process is gone.
- Retention keeps records with a live handle or live host claim (including this process's own fresh claim, which has no handle until the respawn finishes), records that still owe a notification, and `lost` process records until their pid is proven dead.
- A suspended child whose work is in flight is never deleted by TTL. One that still holds undelivered steering past the cutoff is ended through the normal expiry path first.
