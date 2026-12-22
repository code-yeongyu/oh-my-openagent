# TLA-ts negative controls

Run from the repository root with Node 24 and the checker pinned in `.github/workflows/review-evidence.yml`. If `TLA_PACKAGE_PATH` already points to its entry module, skip the install.

```sh
tool=$(mktemp -d)
npm --prefix "$tool" install --ignore-scripts --no-save tla@0.0.24
export TLA_PACKAGE_PATH="$tool/node_modules/tla/dist/index.js"
node scripts/ci/review-evidence.mjs --all
node scripts/ci/check-tla-mutations.mjs
```

For each registered graph the second command checks the original, then replaces one transition fragment at a time in memory. Keep `faults` in sync with the manifest. The flat adoption cases live in `scripts/ci/flat-adoption-mutations.mjs`. Each row specifies a unique source fragment, its replacement, the property name, the last action in the trace and optionally a violation kind (default: invariant). Never change the property to provoke a failure. Missing controls, ambiguous edits, compile errors, surviving faults and different counterexamples fail the run.

These checks show which faults the finite graphs detect. They do not prove source equivalence, OS behavior or deadlock freedom. No current model opts into deadlock checking. A refusal, a settled child or a released worker can be terminal. Other schedules can stabilize at their event bound or wait for external input. The liveness controls assume fairness for the annotated actions; the remaining controls check safety, not eventual progress.

| Model | Scope | Fault |
| --- | --- | --- |
| `omo-native-bun-runtime` | Fixed launcher inputs and fair child entry; stay or refuse after at most one handoff. | Ignore the child pin, stay instead of launching compatible Bun, or block Node child entry indefinitely (liveness). |
| `omo-native-child` | Async spawn, two notifications and eventual finish or drain. | Repeat an interrupt, reset grace, retain listeners, finish twice, lose an exit during drain, listen on Windows, drop a relay, report the wrong signal or stall Windows completion. |
| `omo-native-drain` | One inventory row including malformed input, returning engine calls, at most two polls before the deadline. | Accept incomplete inventory, select a terminal, confuse ownership with reachability, invert refusal, accept unknown or live status, reject valid exit 3, overrun the deadline or stall after one poll. |
| `workpool-ack-reconcile` | One parked worker, sibling and possible reassignment. Closure can race admission. | Count an offer twice. |
| `omo-native-versioned-install` | Single POSIX writer, settled Bun and launcher calls, no filesystem errors. | Ignore a busy stage, mishandle completion markers, reinstall a valid target, retain rejected files, misclassify a stop, publish before verification, lose rollback, skip confirmation, ignore a PATH mismatch or stall after cancellation. |
| `omo-native-flat-adoption` | Two launches by one writer, one shared key, one missing key and one companion file. No I/O errors. | Ignore a pin or marker, select the wrong home, copy invalid settings, skip backup, overwrite newer state, lose independent work, mark too early or too late, misreport adoption or stall after a parse failure. |
| `remote-watch-stop` | Two records in one callback turn; stopping ends delivery. | Deliver after synchronous stop. |
| `remote-watch-shared` | Two holds on one live replacement; excludes pool shutdown. | Omit a reference increment. |
| `remote-watch-detach` | Two watches and one re-hold sharing a detach promise, including late delivery. | Keep a released listener until settlement. |
| `remote-watch-backlog` | One watch and up to three overflowing batches. | Queue duplicate forced reads. |
| `attach-history` | Two snapshot IDs and a three-item history. | Discard the active snapshot. |
| `remote-watch-boundary` | Sequence 257 can recur across replacements. | Replay the boundary record on the same attach. |
| `remote-watch-compaction` | Up to three overflows, two replacements and successful reads. | Accept the high-water sequence twice. |
| `omo-native-setup` | One held plan, two pending stages, decisions and writes settle. | Bypass approval or replan, lose partial progress, count a failed write, prompt on empty work, continue after interruption or stall a write. |
| `remote-watch-recovery` | One failed read racing a queued end. | Report the same loss twice. |
| `remote-watch-relocation` | One move, up to two transport ends and a successful reply. | Drop the restart signal. |
| `wake-fence` | Two row lifetimes, at most four grants, atomic commits and a resumed foreground holder whose own drain admits its queued rows. | Delay retirement past retry three, grant a lease before its due time, lease a session this same foreground holder owns, or retire its requested row before its drain admits it. |
| `wake-probe` | Two contenders, a paused probe and the resumed foreground holder of the session. | Ignore renewal before commit or take over the expired opening its own foreground holder's drain receives. |
| `omo-native-rollback` | Two present stores, one or two distinct sockets, stable records, returning calls. | Ignore a missing index, write before all plans or checks, accept unknown or live ownership, repeat a shared check, write during preview or strand a store. |
| `thread-handover` | Two requests contend for one child. | Treat a transferred child as still available. |
| `task-auto-mode` | One spawn, at most one admitted host pre-warm, boolean store admission and returning probes. | Race two probes, discard a warm answer, repeat or bypass admission, misroute refusal, keep a warm failure, lose fallback, disagree with the session or stall after a failed warm. |
| `task-steering-combined` | One send and one later FIFO arrival. | Erase earlier admitted work. |
| `task-isolation-combined` | One isolated child and two possible apply callers. | Keep capacity after completion. |
| `memory-subscription-stream` | Two subscriptions, two remote edits and one possible inbound failure. | Omit the initial pull when already connected. |
| `omo-native-launch-dispatch` | One launcher dispatch to an interactive or command-specific route; the selected handler settles once. | Eagerly load a command handler on the interactive route, load the wrong handler, or leave dispatch unsettled. |
| `memory-run-wait` | One queued run wait across its watcher, bounded event rechecks, backstop, ledger changes, publication, deadline and cancellation. | Re-read an unchanged ledger, settle present without an outcome, miss a published outcome, time out while queued, stop at the deadline boundary, drop cancellation, leak a resource after settlement, run callbacks after settlement, strand the wait without a wake source, skip the bounded event follow-up or leave rechecks unbounded. |
| `team-pending-ack-scan` | One session file, two pending IDs, appends, unterminated tails, truncation and rotation observed before further appends. | Treat an unterminated tail as visible, skip the truncation or inode reset, ignore one ID in the batch scan or skip its delivery. |
| `computer-windows-lease-verdict` | One capture-exclusion observation set and one fresh ledger measured against a committed baseline. | Drop the pre-affinity visibility guard or treat an UNMEASURED baseline as a drift failure. |
| `computer-session-lock-gate` | Explicit lock probe, capabilities/doctor compatibility, picture state and one gate decision across every supervisor, permission and frame input. | Treat an unknown lock as unlocked, let lock outrank the stop path, report an unreadable probe as available, let permission-missing hide secure input, let doctor disagree with the tool on contradictory fields, mark an unreadable legacy boolean locked, or let relay policy beat a global failure. |
| `computer-p2-probe-verdict` | A reaching control, proven off-Space placement and up to three matrix cells composed of unmeasured, measured and echoing cells. | Check echoes before the incomplete matrix guard. |
| `computer-lease-origin` | One foreground lease over focus and two display Spaces, verified or unverified activation, user moves, idle expiry and restore success or failure. | Advance expected on an unverified activation or report user_moved_on while restoring focus. |
| `computer-lease-input-guard` | One session, at most two guarded leases, one running call, Escape, other and engine-tagged input under yield and hold, repeated observes before the poll that ends the lease, a lost guard, idle expiry and a new user message. | Count engine-tagged input as the user's, end a held lease on ordinary input, let the interrupted call take the lease back, restore twice, let an earlier key hide Escape or let a later key replace an observed Escape. |
| `computer-windows-capture-lifecycle` | One capture at a time over a device kept between captures, up to two GPU losses, faults on live and lost devices. | Keep the device a capture faulted on, or leave the session open after a fault. |
| `computer-win32-input-guard` | At most two leases under yield and hold, a session that may never poll, user and engine input, and a hook thread that stalls, comes back or ends. | Keep the input after an Escape, let the engine press after the user ended the lease, leave a stalled thread's hooks in, poll a lost guard as healthy, watch only for a thread that came back or wait for the session to end a yielded lease. |
| `computer-eval-admission-replay` | One active foreground lease, up to three lease generations, replay sequences 1..3, missing targets, and external revocations. | Commit and tear down the lease before checking the replay sequence. |
| `computer-lease-telemetry` | Two foreground leases in sequence ended by release, idle expiry or stop, a late end signal for an already-ended lease arriving after a new acquire, and repeated end calls with no held lease. | Emit the lease-end observation again on stop after expiry, on a late end arriving after a new acquire, on a lease-less release, or drop the expiry observation. |
| `computer-win32-presence` | One caller, up to two raises, three monitor changes and three placements per raise; a lost surface is followed until the caller lowers it. | Show marks without re-reading the monitors, keep marks for a caller that stopped waiting, or report them gone before the window thread ends. |
| `computer-win32-foreground-lease` | One lease on a target of another desktop, one press, and one window change and one pointer move by the user at any step. The front check and the activation after it are one step. | Activate over the user's window at entry or at restore, keep the front after a late desktop, or move the pointer back with a button down. |
| `computer-windows-capture-lifecycle` | One capture at a time over a device kept between captures, up to two GPU losses, faults on live and lost devices. | Keep the device a capture faulted on, or leave the session open after a fault. |
| `computer-eval-admission-replay` | One active foreground lease, up to three lease generations, replay sequences 1..3, missing targets, and external revocations. | Commit and tear down the lease before checking the replay sequence. |
| `computer-win32-foreground-lease` | One lease on a target of another desktop, one press, and one window change and one pointer move by the user at any step. The front check and the activation after it are one step. | Activate over the user's window at entry or at restore, keep the front after a late desktop, or move the pointer back with a button down. |
| `computer-win32-lease-assembly` | One session at a time, at most two leases, one press at a time, an Escape and a lost presence surface at any step. | Keep an earlier session's tag, press with the surface gone, leave a key down at the end, report an Escape as a loss, take the lease back in the same call or poll only for the Escape. |
| `computer-win32-presence` | One caller, up to two raises, three monitor changes and three placements per raise; a lost surface is followed until the caller lowers it. | Show marks without re-reading the monitors, keep marks for a caller that stopped waiting, or report them gone before the window thread ends. |
