---
name: dori-mode
description: "Runs long-lived work as dori lanes with placement-gated briefs, journaled reports and checkpoints, evidence-gated ready and done steps, a review and merge gate pinned to an exact PR head, and duty, backlog, and hourly loop controls. Use when the user mentions a lane, dori, placement, the gate, duty, a backlog item becoming a lane, ready or done evidence, or asks who is waiting, stuck, or lost."
argument-hint: "<lane-key or task>"
metadata:
  short-description: Dori lane workflow with placement, evidence, and gate discipline
---

# dori-mode

Use this skill when work needs a durable lane instead of a one-shot delegation: a named brief, progress reports over time, checkpoints that survive a restart, nudges while waiting, and an evidence gate before anyone calls it done. The lead owns the board and the gates. Lane workers own the work. Nobody accepts a ready or done claim on trust.

Roles in this build: the `dori-lead` agent owns the board, the `dori-reviewer` agent is a read-only verdict role, and `/dori` opens the lane-board command. The keys `lead` and `duty` are reserved for harness roles and can never name a worker lane.

## Lanes, plain tasks, or teams

Pick the lightest surface that still protects the work:

1. **Lane** (`lane_start` and friends): pick this when the job is long-lived, needs a stored brief, progress reports, checkpoints, waiting nudges, or a ready/done evidence gate. A lane also registers a backing task when the task ledger is present.
2. **Plain task** (`task_create`): pick this for a short delegated job that needs no lane journal, no placement, and no evidence gate. Do not downgrade gated work to a plain task just to skip the gate.
3. **Team**: pick this when several members must coordinate with each other through a shared mailbox and task list. A team does not replace lane gates. A team member doing lane work still reports and checkpoints on its lane.

Do not start a lane for work you can finish in one pass yourself.

## Starting a lane: the placement gate

Call `lane_start` with `key`, `placement`, and `brief`. Two more fields are optional but load-bearing: `sessionID` names the live session that will do the work, `goal` states the target, and `doneContract` records the finish line when it can be checked later.

Placement is gated, with no exceptions:

- `placement` must be one of `web`, `app:vault`, `app:bridge`, `app:confirm`, `none`.
- The brief must contain a line holding only `Placement: <placement>`, and that value must equal the `placement` argument. The first such line in the brief governs. A missing line or a mismatched value is refused before anything is created. Do not invent a placement for work that has none; use `none` only when that is the honest answer.
- `key` is a lowercase slug: segments joined by single hyphens, first segment starting with a letter. Keys `lead` and `duty` are refused outright.
- Lessons are injected into the brief footer by `lane_start`, capped at 4 global plus 8 repo lessons. Do not paste an unbounded lesson list into the brief yourself.

Find a session first with `lane_sessions` when you need one to attach, and confirm it live with `lane_probe` before you trust it. Probe words: `idle`, `working`, `waiting`, `blocked`, `done`, `error`, `unknown`, `shell`, `gone`. Read recent transcript with `lane_read`. Without a `sessionID` the lane starts in `waiting` with no confirmed worker.

### Startup verdicts on the `lane_start` result

| Verdict | Meaning | Your move |
|---|---|---|
| `STARTUP_OK` | A session was given and its probe confirmed it is live. | Worker is real. Proceed. |
| `STARTUP_ERROR` | The probe failed, or the runtime is absent while a goal was given, so the goal cannot be confirmed. | Fix the session or runtime before trusting this lane. |
| `STARTUP_NO_GOAL` | No session was given, or the runtime is absent and no goal was given. The `runtimeAbsent` field tells the two apart. | Lane is registered but has no confirmed live worker. Attach or probe a session. |

## While the lane runs: reports and checkpoints

Workers keep the lane moving with two journal verbs. The lead reads through `lane_status` (one lane by `key`, or the whole board with counts by status when no key is given).

1. `lane_report { key, text, status?, evidence? }` appends a progress entry. Report at milestones, and whenever you are blocked or waiting on someone. Optional `status` is `working` or `waiting`. A report resets the lane nudge counters and stamps the last-report time, so silence after a report is a new wait, not an old one.
2. `lane_checkpoint { key, stepId, result?, evidence?, remoteEffect? }` records a finished step exactly once per `stepId`. First close wins: a repeat `stepId` returns the existing record with `appended: false` instead of overwriting. Use one stable `stepId` per finished step so completed work survives a restart and is never double-counted.

Cadence rule: report as things happen, checkpoint when a step is actually finished. A lane with thin or missing reports is unverified, whatever its status says.

## Ready: evidence is the price

Call `lane_ready { key, evidence }` only with a non-empty `evidence` list of concrete proof strings: what was run, what passed, where the artifact is. Vague strings ("looks good", "tests pass") are not evidence. The lane moves to `ready` only from `working` or `waiting`, and the call appends a ready entry to the journal.

## Done: clean, pushed, and re-checked

Call `lane_done { key, cwd? }` only from `ready`. It refuses from any other status. It also refuses a dirty worktree and unpushed commits, and it refuses when the lane carries a done contract that live verification does not satisfy. When no done verifier is registered, the result keeps `doneContractVerified: false`: the claim is evidence only, not verified. On success the lane becomes `done-claimed`, which is still only a claim. Treat it as finished (`verified-done`) only after your own re-check below.

## Done-claim skepticism

Before you believe `ready` or `done-claimed`, re-read the proof yourself:

1. Read `lane_status` for the lane: report and checkpoint counts. Thin or missing journals contradict a confident claim.
2. Probe the session with `lane_probe`. A `gone` or `error` word contradicts a live-worker claim.
3. Re-run or re-open the cited evidence now: the tree is clean and pushed, the named tests or commands pass at check time, the named files and URLs show what the report says.
4. Re-check every `Done =` signal in the lane contract at check time. A signal that was true earlier and is false now blocks the claim.

## The merge gate

Merging belongs to the gate, never to a lane worker's word. The gate fails closed: missing tooling, an unavailable reviewer, unreadable check data, or a stale receipt all refuse.

### `lane_review { pr, headSha?, laneKey?, goal? }`

Runs a reviewer pass pinned to an exact head SHA (resolved live via `gh` when `headSha` is omitted; `gh` is probed first and a refusal names it). Prior receipts at that head are cleared before the review starts, so an old pass can never cover a new head. The reviewer reply must carry exactly one column-zero verdict line: `VERDICT: PASS` or `VERDICT: BLOCKED`, nothing after it, and no second verdict line anywhere. A bulleted, indented, unknown-valued, duplicated, or conflicting verdict line poisons the scan and reads as no verdict. Only `PASS` with checks gathered at review time writes a terminal receipt at that exact head. `BLOCKED`, a malformed verdict, an unavailable reviewer, or unavailable checks write no receipt and the gate stays closed. Any later push voids the receipt; the new head needs a new review. The `dori-reviewer` agent is read-only: it inspects and reports, and never edits, commits, pushes, merges, or moves lane status.

### `lane_merge { pr, dryRun? }`

Merges only when every condition holds live: `gh` present, a `PASS` receipt exists at the current head, receipt and live checks are non-empty with at least one pass, and the latest `pull_request` workflow runs for the branch at this head all completed with success. Unreadable or empty Actions data refuses. `dryRun: true` reports the decision without merging. A real merge runs the merge pinned to the current head commit. Every outcome is `MERGE_OK` or `MERGE_REFUSED` with a code. A refusal means fix the named condition (usually: re-run `lane_review` for the current head), then retry. Never merge on a lane worker's word.

### `lane_verify_pr { pr, laneKey? }`

Read-only identity check: resolves the live head SHA and branch via `gh`, lists files changed since the base ref, and reports whether a test file changed (test infix or suffix, or a test path segment). Use it to confirm a fix actually ships with a test before you spend a review on it. Refuses when `gh` is unavailable.

### Done signals: `lane_claim_done` and `lane_object_done`

- `lane_claim_done { key, evidence? }` records a done claim for the lane and writes a claim record with a settler time five minutes out, when a daemon sweep rechecks claimed lanes. It tries to move the lane to `done-claimed` and labels honestly whether that update landed.
- `lane_object_done { key }` is for lanes carrying a done contract. Contract lines look like `Done = <kind>: <spec>`. Kinds: `merged`, `closed`, `published`, `command`, `file`, `url`. Each signal is re-verified live at claim time through the gate ports: a PR state is read now, a command is re-run, a file is opened, a URL is fetched. Malformed lines, a missing contract, or any failing signal refuse with per-signal reasons. There is no caching and no trust in an earlier reading: a signal true yesterday and false now blocks the claim. On a full pass it writes the same claim record with source `object_done`.

## Backlog, duty, and the hourly loop

These tools are landed. Timers themselves live in the companion daemon; when the daemon is absent the tools still serve on-demand reads and say so.

### Backlog

| Tool | Use |
|---|---|
| `backlog_add { title, body?, placement? }` | Add an item. A missing or non-canonical placement stores as `none` and lands in the needs-placement bucket. |
| `backlog_list { placement?, status?, needsPlacementOnly? }` | Read items, the needs-placement bucket, and the corrupt-record count. Statuses: `candidate`, `decided`, `dropped`, `imported`. |
| `backlog_import { limit? }` | Pull GitHub issues in as backlog items, deduplicated by issue number. Needs `gh` on PATH; a refusal names it. Issues without a canonical placement line land in needs-placement. |

A backlog item is not a lane. It becomes one only when you write its brief with a canonical `Placement:` line and call `lane_start`. Items without a placement stay on the backlog; do not invent one.

### Duty

Duty is a minute-scale operator, not a lane worker and not a judge of done. Its tick, in order: stop file first, single-writer lock, inbox flushed as one batch per target, waiting lanes nudged at 10 and 20 minutes, escalation to the lead at 40 minutes, `[STUCK]` emitted once per stall, lost lanes latched once. A `waiting` lane is exempt from lost detection; silence there is expected, so it gets nudges and escalation but never a lost mark. Ready, done-claimed, and closed lanes get no nudges.

Your control surface:

- `duty_status`: stop-file presence with reason and time, the last tick summary, and lane counts by status. Check this before assuming ticks are running.
- `duty_stop { reason? }`: writes the kill-switch stop file so the next tick does nothing but report stopped. Only `duty_resume` clears it; a tick never deletes or overrides a stop file itself.
- `duty_resume`: removes the stop file so ticks run again, and reports whether one was present.

### Hourly loop

- `loop_status`: the loop lock holder, a summary of the newest run record, and the run record count. A lock held by someone else means that hourly tick belongs to them; do not run a second writer beside it.

## Messenger: not landed in this build

No messenger send, status, or transcribe tool ships in this build. Do not invent a messenger tool name or call one; an unknown-tool error is the expected result, not a cue to retry variations. Handle external chat outside the lane tools, through the lead or the human.

These rules hold regardless of surface, and they already bind every lane artifact you write:

1. Secrets never travel as values. Briefs, reports, checkpoint evidence, and ready evidence carry references (an env name or a token-file path) at most, never token values, cookies, or credentials.
2. Token setup is a dedicated, human-run ceremony outside lane tools. Lanes receive a path or reference, never the secret itself.
3. Do not paste chat content that contains a secret into a report, a brief, or evidence. Redact first, or reference the item by ID.

## Refusals: what they mean and what to do

| Refusal | Meaning | Remedy |
|---|---|---|
| Placement missing, non-canonical, or mismatched | `lane_start` stopped before creating anything; the brief line and the argument disagree, or no line exists. | Put one `Placement: <value>` line alone in the brief, equal to the argument, first such line governs. Retry. |
| Reserved or invalid lane key | `lead` and `duty` name harness roles; other invalid keys break the slug grammar. | Pick a lowercase slug key starting with a letter. |
| Host guard refused launch | The host-capacity predicate (load, memory, disk) said no at `lane_start` time. | Wait for capacity to free up, then retry. Do not work around the guard. |
| `lane_ready` without evidence | Ready requires a non-empty list of concrete proof strings. | Run the checks, then call `lane_ready` with what proves it. |
| `lane_done` from a non-ready status | Done is reachable only from `ready`. | Mark ready with evidence first. |
| Dirty worktree or unpushed commits | `lane_done` re-reads git state and found uncommitted changes or commits with no upstream. | Commit or stash the tree clean, push with an upstream, then retry. |
| Done contract not satisfied | A `Done =` signal failed live re-verification, or a line is malformed. | Fix the named signal (for example the PR state or the named file), then claim again. |
| `doneContractVerified: false` | No verifier is registered, so the done claim rests on evidence alone. | Treat the lane as claimed, not verified. Skepticism checklist above applies in full. |
| `MERGE_REFUSED`, no receipt at head | No `PASS` receipt exists for the current PR head, or the head moved since review. | Run `lane_review` for the current head, then merge. |
| `MERGE_REFUSED`, checks empty, failing, or unreadable | The gate could not read a non-empty green check set at this head. | Wait for or fix the checks, confirm with `lane_verify_pr`, then retry. Unreadable data always refuses. |
| Malformed verdict | The reviewer reply had no valid column-zero verdict, a poisoned verdict-shaped line, or more than one verdict line. | Re-run the review. The verdict must be exactly one last line at column zero: `VERDICT: PASS` or `VERDICT: BLOCKED`. |
| `gh` unavailable | Review, merge, verify, and backlog import all need the GitHub CLI. | Install `gh`, authenticate it, then retry. The refusal names the missing binary. |
| Duty stopped | The kill-switch stop file is present; ticks report stopped and do nothing else. | Only a human `duty_resume` clears it. Do not delete the stop file behind its back. |
| Loop lock held | Another writer owns the hourly loop or duty tick. | Skip this tick and read the holder from `loop_status` or `duty_status`. One writer at a time. |

## Lead workflow, end to end

1. Open with `lane_status` (no key) for the board: counts by status, then drill into one lane by `key` when a decision needs its record.
2. Decide lane, plain task, or team using the table above. Write the brief with its `Placement:` line before any `lane_start` call.
3. Call `lane_start`. Read the startup verdict before trusting the lane. `STARTUP_ERROR` and unattached `STARTUP_NO_GOAL` lanes have no confirmed worker.
4. Let the worker report and checkpoint. Answer nudges with `lane_report` activity, not acknowledgements; a fresh report is what resets nudge timing.
5. When the worker calls `lane_ready`, check its evidence against the skepticism list before you accept the status.
6. Call or accept `lane_done` only from `ready`, with a clean pushed tree. For contract lanes, prefer `lane_object_done` so every `Done =` signal re-reads live.
7. For PR work, run `lane_verify_pr`, then `lane_review` at the exact head, then `lane_merge` (or `dryRun` first when the merge is sensitive). A refusal is a checklist, not a suggestion to force it.
8. Keep the backlog honest with `backlog_list` and `backlog_import`; promote an item to a lane only by writing its placement-gated brief.
9. Check `duty_status` and `loop_status` when lanes seem unattended. Stopped duty and a held lock explain silence better than suspicion does.
