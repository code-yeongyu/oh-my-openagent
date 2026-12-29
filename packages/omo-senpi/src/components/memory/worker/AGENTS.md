# memory worker

Runs reflection and dream children as detached `senpi -p` processes and owns their durable run lifecycle: supervision, finalization, crash reconciliation, model choice, health and completion delivery. Facts and Kibitzer children run in-process and are not supervised here.

## Where to look

| Path | Purpose |
|------|---------|
| `runner*.ts` | One run end to end: preflight, spawn, settlement, publication. |
| `spawn*.ts` / `reflection-spawn-input.ts` | Spawn contract, payload, child arguments and supervisor launch. |
| `memory-run-supervisor.ts` / `supervisor-*.ts` | The supervisor process: bootstrap handshake, hard deadline, containment. |
| `child-credential-env.ts` / `child-edits-commit.ts` / `child-write-confinement.ts` | Least privilege for the child. |
| `run-artifacts.ts` | Atomic run-directory writes and the run ledger. |
| `run-finalization*.ts` / `run-integration-hold.ts` | Terminal state machine and the git decision. |
| `run-reconciliation*.ts` / `run-ghost-active.ts` / `run-temporaries.ts` | Crash recovery and cleanup at startup. |
| `resolve-model.ts` / `model-*.ts` / `registry-fallback.ts` | Model candidates, cost, preflight and retry classification. |
| `completion*.ts` / `entry-renderers.ts` | Durable completion records, delivery and rendering. |
| `health.ts` / `health-alert.ts` / `failure-policy.ts` / `park-alert.ts` / `remediation.ts` | Derived health, park signal and user-facing hints. |

## Least privilege (#16172, #17576)

- The child gets `read,grep,find,ls,edit,write,revert_file,delete_file` only: no shell, and never a `--fork` of the parent session.
- Its environment loses repository credentials: the names in `child-credential-env.ts` and every `GIT_*`. Model provider keys stay.
- The child never runs git. The parent stages and commits its edits, gives an emptied note its text back, takes the message from `commit-message.txt` in the run directory, or from the worktree root when the child put it there (that file is never committed; a run with a target document leaves one that an earlier run committed as it was), and adds `Agent-ID`.
- The parent runs no git command against a worktree whose git administration files the child changed.
- Writes stay inside the child's own worktree, outside its `.git`, plus the commit message file. Reads stay inside that worktree and the run's input files, and only senpi's own `read`, `grep`, `find` and `ls` work. `write-confinement.mjs` enforces both and is loaded with an explicit `--extension`, so it holds under `--no-extensions`, with the sandbox off, and on Windows.
- senpi only warns when an extension fails to load, so the guard leaves `confinement-loaded` in the run directory once it is in force, and `child-edits-commit.ts` keeps no edits without it.
- That extension fails closed for every file tool on a senpi without the filesystem policy API, and it guards `apply_patch` separately because that tool bypasses the policy.
- The extension also keeps existing notes (#16207): `write` only creates files, `read_only: true` notes stay as they are, and only a dream changes `notes/facts/`. The completion gate (`completion-protected.ts` in memory-core) restores what still got through.
- Inside the memory area the OS sandbox grants only the active run's worktree and session directory, never the parent repository or a shared parent directory. Outside it, the child also gets the engine's agent directory.

## Supervision

- The supervisor and the child bootstrap are detached on every platform. POSIX ends the process group with SIGTERM, then SIGKILL after the grace. Windows has no graceful signal, so `taskkill /T /F` ends the tree at the end of the grace.
- The child stays idle behind a pipe gate until its lease ownership and ledger are durable.
- Whichever enforcer reaches the deadline first writes `deadline-<attempt>-<hardDeadlineAt>.reached` before it signals. That marker keeps a timeout provable across a clock rollback; a plain TERM is not deadline evidence.
- Every process start identity goes through memory-core's reader, on both the supervisor and the parent side. A second scheme makes live runs look reused (#8304).
- Waiting for an outcome uses a file watcher with a slow recheck, because the watcher can miss the atomic rename. A wait that ends by abort is not proof of a timeout.

## Finalization and reconciliation

- A run moves through claim, gate, settle and reconcile. Matching published outcomes win races, an abandoned run is never published, and an inactive run must not complete.
- A dirty parent repository holds the validated run and retries only the integration, never the model run. After the orphan grace it settles as `parent_dirty` (#15414).
- A worktree or branch that cannot be removed after the decision is durable records `cleanupIncomplete: true` instead of throwing, so a landed reflection still settles.
- A run that already has `final.json` or `abandoned.json` is never quarantined. Under a dead launcher its reservation is released as `failed` and the directory stays untouched.
- Quarantine leaves the evidence untouched and releases the reservation. It covers an unreadable ledger or a run past the launch window with no prelaunch file, both only under a launcher proven dead on this machine, and a terminal claim that cannot be recovered.
- Recover a dead supervisor's child tip only when `child-exit.json` records this run and attempt exiting 0, unsignalled, not timed out, and before the hard deadline. Anything else fails closed.
- A run directory that shares its id with the live reservation but predates it is skipped for the rest of the pass, so it never settles the live reservation. It must not hide a launcher proven dead either: that reservation is still released as `failed`, and the old directory stays untouched.
- The orphan sweep treats the active and pending reservations and every non-terminal run directory as live, and leaves anything younger than `REFLECTION_ORPHAN_GRACE_MS` alone. A pass that defers on a busy scheduler lock never sweeps, and a sweep failure warns without failing the pass.
- Only complete `.json.tmp-<uuid>` and `.json.tmp-<pid>-<uuid>` files older than 24 h are removed, and a recorded pid must be proven dead.
- The per-turn pass uses `waitPolicy: "none"` and never waits on another run's deadline.

### Replaying a set-aside queue (#15917)

Reconciliation first moves a stale `pending.json` to `pending.json.stale-<time>` and never deletes it. A queue is stale 24 h after its dead local holder's lease ended, or 24 h after it was written when no reservation is active and no run is unfinished. Live, unprovable and other-machine launchers keep the queue.

To replay a run on purpose, make sure `runtime/reflection/` has no `active.lock`, then run `cp pending.json.stale-<time> pending.json` there. The copy gets a fresh mtime, so the next session promotes and launches it.

## Rules

- `health.ts` is read-only: no writes, no transcript entries, no notifications. A failure streak whose newest failure is older than `REFLECTION_HEALTH_STALE_MS` reports 0.
- Write run state through `run-artifacts.ts` (temporary file, rename, mode 0600).
- Never hide a cause found before the spawn behind `child-stderr.log`; no child ran in that path.
- Never publish a failed child's output into the memory repository; keep the cursor retryable.
- A model failure that cannot be retried must not consume the model chain.
- Provider names contain no `/`; model ids may (`model-preflight.ts`).

## Tests

Tests use real subprocess, filesystem and git seams in `tmpdir()` fixtures. Races and crash windows have dedicated files: `run-finalization-race`, `run-finalization-crash`, `run-terminal-precedence*`, `run-reconciliation-handoff`, and `*.ic8.test.ts` for process groups.

```bash
bun test packages/omo-senpi/src/components/memory/worker
bun check --no-script --all -p packages/omo-senpi/tsconfig.json
```
