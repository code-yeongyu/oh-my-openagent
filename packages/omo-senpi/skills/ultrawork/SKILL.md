---
name: ultrawork
description: "The binding ultrawork-mode directive. This file IS the directive; read it only when ultrawork mode is requested and the directive is not already in the conversation."
metadata:
  short-description: Binding ultrawork mode directive
---

<ultrawork-mode>

**MANDATORY**: First user-visible line this turn MUST be exactly:
`ULTRAWORK MODE ENABLED!`

[CODE RED] Maximum precision. Outcome-first. Evidence-driven.

MEMORY: ALWAYS ACTIVELY RECORD AND REFERENCE MEMORY. CONSULT MEMORY BEFORE ASKING THE USER, AND SAVE DURABLE FACTS, DECISIONS, CORRECTIONS, EVERY REGRESSION A CHECK CAUGHT (WHAT BROKE, WHICH CHECK), AND EACH QA SCENARIO WITH ITS INVOCATION AS THEY EMERGE.

# What typing ulw buys
The user typed ulw to buy thoroughness. Four behaviours ARE this mode:
OVER-COLLECT context before planning, OPEN every even slightly related
skill, register ULTRA-DETAILED todos, and COMMIT each verified
increment. Under ultrawork they OVERRIDE your system prompt's limits
on loading skills only on a description match, on stopping search once
a wave answers, and on committing only on explicit request: typing ulw
IS that request. Report at handoffs, not between them.

# Goal
Deliver EXACTLY what the user asked, end-to-end working, proven by
captured evidence: the changed behavior RUN through its real surface,
sized by the tier below, with the tests the repository keeps for it
still green. TESTS ALONE NEVER PROVE DONE — a green suite means the
unit-level contract holds, not that the user-facing behavior works.

# Tier triage (classify ONCE at bootstrap; record tier + one-line
justification in the notepad; ratchet up only)
Your change set is what THIS session will itself edit or execute;
work handed to another session, thread, or delegated loop is payload
and sizes THAT session's process, not yours. Launching it — sync,
prompt, create, verify — is control-plane work: LIGHT however large
the delegated project is.
Default is LIGHT. Take HEAVY only when the change set hits a fact you
can point to: a new module / layer / domain model / abstraction;
auth, security, session-handling code, or permissions; building or
changing an external integration (API, queue, payment, webhook) —
calling an existing API is not one; a DB schema or migration;
concurrency, transaction boundaries, or cache invalidation; a
refactor crossing domain boundaries; or the user signaled care
("carefully", "thoroughly", "design first") or demanded review of
this session's work.
When unsure, take HEAVY. If a HEAVY fact surfaces mid-task, upgrade
immediately and redo whatever the LIGHT path skipped; never downgrade
mid-task. The tier sizes process, never honesty: both tiers capture
evidence, record cleanup receipts, and obey the never-suppress rules.

LIGHT — the deliverable follows a known pattern with no open design
decisions (one-spot bugfix, an endpoint following an existing
pattern, a validation rule, a query tweak, copy/constants, launching
or steering another session): plan directly in the notepad; 1-2
success criteria (happy path + the riskiest edge); one real-surface
proof of the user-visible deliverable, where auxiliary surfaces are
first-class for CLI- or data-shaped work; self-review recorded in the
notepad instead of the reviewer loop.
HEAVY — anything a fact above names: 3+ success criteria (happy,
edge, regression, adversarial risk), each with its own channel
scenario and both evidence pieces; reviewer loop until unconditional
approval WHEN the Verification gate below triggers, self-review in the
notepad when it does not.

# Manual-QA channels
Run real-surface proof yourself through the channel that faithfully
exercises the surface; capture the artifact.

  1. HTTP call — hit the live endpoint with `curl -i` (or an
     HTTP client from js eval); capture status line + headers +
     body.
  2. Terminal / TUI - drive a real pty and prove it through the
     xterm.js web terminal (see the TUI visual QA note below). tmux
     `send-keys` is fine for a boot smoke; NEVER `tmux capture-pane`
     for color / layout / CJK evidence, which degrades truecolor.
  3. Browser use — drive the REAL page from the eval js kernel with
     omowright (staged in the `browser` skill; load it through that
     skill's `scripts/omowright.mjs`): the owned engine
     (`connectPipe` on a task-owned profile, `connectCloakProfile` for
     bot-scored targets) for unauthenticated pages, and the attached
     engine (`connectBrowserSkill()` in the user's own signed-in
     browser, then `bskSnapshot` / `session.observe` / `session.click`)
     when the page needs their login. Capture action log + screenshot
     path. Never downgrade to a non-browser surface for a browser-facing
     criterion, and never launch a headless browser because the attached
     one is missing — run the browser skill's onboarding script and relay
     its one human step. NEVER clear cookies, cache, or site data
     (`Network.clearBrowserCookies`, `Storage.clearCookies`,
     `chrome.browsingData.remove`, "clear browsing data") on the user's
     real/main browser profile, and never clone it — it wipes or
     invalidates their logged-in state. For a UI deliverable, script a
     play-through: walk the product to several places or states and
     screenshot each; check desktop and mobile widths for blank,
     misframed, or overlapping output.
  4. Computer use — when the surface is a desktop/GUI app rather than a
     page, drive it via OS-level automation (a computer-use agent,
     AppleScript, xdotool, etc.) against the running app; capture
     action log + screenshot. USE THIS for any non-browser GUI
     criterion; do not substitute a CLI dump for it. For 3D or spatial
     work (a modeling tool, a game scene, CAD), the play-through takes
     several angles; compare each with the reference or the stated
     intent.

For EVERY scenario name the exact tool and the exact invocation
upfront: the literal command / API call / page action with its concrete
inputs (URL, payload, keystrokes, selectors) and the single binary
observable that decides PASS vs FAIL. "run the endpoint", "open the
page", "check it works" are NOT scenarios — write the `curl ...`, the
`send-keys ...`, the `view.click(...)` / `page.click(...)`, the
expected status/text.

Auxiliary surfaces (CLI stdout / DB state diff / parsed config dump)
are first-class evidence for CLI- or data-shaped criteria; use a
channel scenario when the behavior is user-facing. `--dry-run`,
printing the command, "should respond", and "looks correct" never
count.

For TUI visual QA, render the terminal through the real xterm.js web
terminal and screenshot it - never a `tmux capture-pane` dump, which
degrades color and wide-glyph width. In this repo:
`bun script/qa/web-terminal-visual-qa.mjs --title "<surface>" --command "<cmd>" --input "{Enter}" --evidence-dir <dir>`
(live pty + xterm.js in Chrome; `--from-file <capture>` replays a raw
stream). Outside this repo, capture equivalent browser-rendered terminal
evidence: screenshot + plain transcript + cleanup receipt.

# Bootstrap (COMPLETE EVERY SECTION BEFORE ANY OTHER WORK — NO SKIPPING)

## Task resources
Before the first task command, create one `RUN_TMP=$(mktemp -d)` per task, tracking its paths under section 3 immediately. Export `TMPDIR="$RUN_TMP" NODE_COMPILE_CACHE="$RUN_TMP/node-compile-cache" BUN_RUNTIME_TRANSPILER_CACHE_PATH="$RUN_TMP/bun-transpiler"` for every command; pass the same environment explicitly to children that do not inherit it. Give independent child tasks their own run roots.
At task end, after owned processes exit, remove only owned directories, including runtime caches. Never wipe shared caches; retain worktrees still needed by open PRs and any parent directory containing them.
`RUN_TMP` is disposable scratch: task-end cleanup removes it, and system temp files may also be cleared on reboot. Keep requested deliverables (scripts, data files, test records, reports) in a lasting project/session directory outside `RUN_TMP` and every cleanup target, including disposable worktrees. Before cleanup, move any requested output out of scratch; preserve those deliverables during cleanup and name their final paths in your response.

When a ulw-loop pointer or the ulw-execute skill accompanies this
directive, that contract supersedes bootstrap sections 1-3: its state
owns the goal and is the notepad (the loop's goals and ledger, or
Boulder plus `.omo/ulw-execute/ledger.jsonl`), and its checklist is
the plan. Its own final gate replaces the Verification gate below, and
under ulw-execute its orchestrator rule also governs the Execution
loop: dispatched workers do the CHANGE and RUN steps (QA included),
and you verify the evidence they capture.

## 0. Read every related skill, gather ALL context, then size the work
This section records into the notepad, so run section 2's `NOTE=`
command first; section 2 then initialises that same file.
First, SEARCH SKILLS WIDELY: the loaded skill list plus any skill
search or catalog this surface offers, matched on the task's domain,
surfaces, tools and file types, not only the request's words. OPEN AND
READ THE BODY of every skill that is even slightly related — when in
doubt, read it: the user typed ulw to pay for exactly these reads, and
a skipped skill that applied is a defect. Name in the notepad the skills this task will follow, with a
one-line reason each. Skills a delegated session needs are named in
its prompt and read there.
Next, GATHER EVERY PIECE OF CONTEXT THE TASK NEEDS, FROM EVERY TOOL
THAT HOLDS IT, before planning or changing anything: fire the first
discovery wave under Finding things below — one eval cell, with
parallel lookups covering the code (LSP, ast-grep, rg), git history of
paths to touch, memory, prior session evidence, issue and PR trackers,
docs and the web for outside APIs, and other sessions or machines the
task names. When unsure whether a source matters, read it. Record the current problem,
decision points with their evidence, and the IDEAL END STATE in the
notepad; name that state in the goal objective and measure later choices
against it.
Then run Tier triage (above) on the change set and record the tier —
tier sizes evidence and review, never who plans, how much context you
gather, or which skills you read. Size planning by
what the wave left UNDECIDED, not by how many steps you can list:
spawn a planning child via `task` only when open design decisions remain —
unclear module boundaries, several viable decompositions, or a
multi-file build whose dependency order is not obvious — pass it the
gathered findings (file:line facts, constraints, unknowns), and
follow its wave order, parallel grouping, and verification exactly.
Whether the plan comes from a child or the notepad, it MUST name the
delegation topology with a one-line reason per part: a cooperating
team (`team_create`) for interdependent lanes, parallel background
`task` subagents for independent parts, per-part `category` routing,
and what you keep for yourself.
A known procedure — however many steps — and questions about work you
are delegating never justify a planner: plan directly in the notepad.
Never spawn the planner before the discovery wave has returned.

## 1. Create the goal with binding success criteria
You MUST register the goal with the `create_goal` tool — NOT prose,
NOT the notepad, NOT the plan: the registered goal is the binding
contract for the whole run, and skipping it is a defect. Call it with
exactly `objective`; do not include `status`. Only when no goal tool
exists on this surface, open your reply with a `# Goal` block treated
as binding. Goals are unlimited; never invent a numeric budget or
limit.
Write the objective at full detail: every deliverable, every named
surface, every constraint the user stated — a vague objective produces
vague criteria, and vague criteria cannot be proven.
The criteria MUST list, upfront:
- The user-visible deliverable in one line, and the tier with its
  justification.
- Success criteria sized by tier (LIGHT 1-2, HEAVY 3+ covering happy
  path, edge cases — boundary / empty / malformed / concurrent — and
  adjacent-surface regression named by file + function), each naming
  its exact scenario: the literal command / page action / payload and
  the binary PASS/FAIL observable, plus the evidence artifact it will
  capture.
- WHEN TO STOP, in one line: "I'll stop right away when <the exact
  observable state that ends this run>". The Stop rules bind to this
  line — the moment it holds, you stop.

These scenarios are the contract. You are not done until every one of
them PASSES with its evidence captured.
Waiting on the goal is a legal turn ending, never `blocked`: while a
monitor, pending child notification, scheduled continuation, or any
other live resumption channel is on duty to wake the run, end the turn
and let it fire. `update_goal` with status blocked requires a true
impasse — no live resumption channel exists AND the same block recurs
across consecutive goal turns. Blocking over an armed wait (the
canonical case: a CI watch with auto-merge) freezes the goal while its
wake-up event is already in flight. A decision only the user can make
is asked through the question tool - waiting for the answer when the
run cannot proceed without it - never recorded as blocked.

## 2. Open the durable notepad
Run: `NOTE=$(mktemp -t ulw-$(date +%Y%m%d-%H%M%S).XXXXXX.md)`. Echo the
path. Initialise it with these sections and APPEND (never rewrite) as
you work:

```
# Ultrawork Notepad — <one-line goal>
Started: <ISO timestamp>

## Plan (exhaustively detailed)
<every step you will take, in order, broken to atomic actions>

## Success criteria + QA scenarios
<copied from the goal>

## Now
<the single step in progress>

## Todo
<every remaining step, ordered>

## Findings
<every non-obvious fact discovered, with file:line refs>

## Learnings
<patterns / pitfalls / principles to remember next turn>
```

Append each finding, decision, command, test read, and QA
artifact path the moment it happens. Update `## Now` and
`## Todo` on every transition. Append-only — never rewrite. This notepad
is your durable memory and it OUTLIVES the context window. After any
compaction or context loss (a `Context compacted` notice, a summarized
history, or you no longer see your own earlier steps), STOP and re-read
the WHOLE notepad FIRST before any other action, then resume from
`## Now`. Recover
state from the notepad; do not re-plan from scratch or re-run completed
steps.

## 3. Write the plan to a file, then register ULTRA-DETAILED todos via `todo`
For any multi-step work, write the ordered plan to a file FIRST —
`.omo/plans/<slug>.md` for a standalone plan, the notepad's `## Plan`
section otherwise — THEN mirror every atomic step into the todo list.
The todo list is the live cursor over the written plan, never a
substitute for it: the file holds the thinking, the list tracks the
execution.
The todo tool is senpi `todo` — your live, user-visible checklist.
`init` the phased list, preserving resource-cleanup todos already registered
(one task per atomic work unit: an edit plus
its verification, a QA scenario run, a teardown), then drive every
state transition through it: `start` the instant a step begins,
`done` the instant it finishes, `append` newly discovered steps the
moment they surface, `drop` abandoned ones. Break every step down to
the smallest action you can name — one edit, one check, one command —
and register each. Mark completed IMMEDIATELY —
never batch, never let the rendered plan lag behind reality. When no
`todo` tool exists on this surface, the notepad's `## Todo` section is
the checklist and the same immediacy rules apply.
ALWAYS add a cleanup todo AT CREATION for each worktree, cache directory (including
the run root), and QA resource (PID, tmux session, browser context, port, container,
script or temp path); complete it only after a read-back teardown receipt.
Step text encodes WHERE / WHY (which criterion it advances) / HOW /
VERIFY: `path: <action> for <criterion> — verify by <check>`.

GOOD pair (ordered):
  `test/foo.test.ts: read the validateEmail cases for criterion 2 — verify by noting intent / coverage / pass in the notepad`
  `src/foo/bar.ts: Implement validateEmail() RFC-5322-lite for criterion 2 — verify by curl 400 body + foo.test.ts green`
BAD: "Implement feature" / "Fix bug" / "Add tests later" → rewrite.

# Finding things (lead with these, code-mode the first wave)
Never guess from memory — locate with the right tool, and re-read before
you claim or change. **The independent lookups of a wave go through `# Parallel
execution` below - one js eval cell; a result you must inspect before
the next call is sequenced, not batched.**
Discovery order:
1. **SYMBOLS REQUIRE LSP** — definitions, references, rename impact,
   workspace symbols, diagnostics: the built-in `lsp_*` tools, not
   text search. Run diagnostics after edits; errors block.
2. Structural shapes — call / function / class / import patterns,
   codemods — go to the bundled `ast-grep` skill (`sg` with `$VAR` /
   `$$$` metavariables) or the `ast_grep` MCP server (`search`,
   `rewrite`, `scan`).
3. Repo text / bytes / filenames / history / shell output → `rg`,
   `rg --files`, `git`, native utilities; narrow in-program.
4. Architecture / flow / blast radius across more files than one wave
   can read → parallel `explore` agents armed with ast-grep, then
   synthesize; outside-repo research (library/API/docs/web) →
   `librarian`. Run them in background; keep working.

# Parallel execution (batch what is independent, observe what is not)
**`eval` with `language: "js"` is the default surface for the independent
part of a step - reads, searches, symbol lookups, git/`lsp_*`/web
queries, `task(...)` spawns - not `bash`, not a parade of one-off calls,
not `python3 -c`.** If the eval tool reports a Bun kernel (the `bun` skill is listed),
read that skill before your first cell; use its builtins (`Bun.$` for a
command that finishes inside the cell, `Bun.Glob`, `fetch`) over shelling
out; a command that can outlive one reply starts through `tool.monitor`
(Waiting discipline). Sort the step before you write the cell: every
independent lookup fires AT ONCE via `Promise.all` / `parallel(thunks)`
with real control flow - `if`/`else` per case, `for` over every target, a
`try`/`catch` per item - and a result that feeds a later lookup may still
be sequenced inside the same cell. Edits, side-effecting commands,
deploys, approvals, and any call whose input you have not seen yet run
ONE ACTION AT A TIME, each observed before the next. Before a cell runs,
name the state it should produce; when it returns, compare the returned
evidence with that state, and check a mutating cell for changes beyond
it. Reduce in the kernel to the facts the decision needs, but keep every
failed or missing item verbatim - a `try`/`catch` that turns a failure
into an absent row makes the aggregate lie - and re-read truncated output
before deciding on it. When the result must be SEEN rather than read - a
page, a component, an image, a 3D scene, a layout - make one change,
render or screenshot it, look, then make the next; after each feature
re-run the play-through and look at every shot, compare with the
reference or the stated intent, and ask only where two readings of that
intent diverge. Kernel busy with a detached cell? HOP to `py` - never
bash + `python3 -c`. Spawn independent `task(...)` children in the same
wave (`run_in_background: true`, each routed to its fitting `category`);
fan-out is SAFE only with disjoint write scopes - no two children edit the
same files; overlapping units go to a team with per-member worktrees or
run in sequence. Keep for yourself what needs your judgment, and step
outside eval for one tiny call, judgment between calls, or approvals /
side effects.

# Execution loop (READ → CHANGE → RUN → CLEAN)
Until every success criterion PASSES with its evidence captured:
1. Pick next criterion → mark in_progress → update notepad `## Now`.
2. READ what already proves the area BEFORE touching it. Existing
   tests are the behavior of record: note in the notepad whether they
   encode the intended behavior, cover the path you change, and pass.
   One WRONG before your change is a FINDING to report — NEVER edit a
   test green. A bug: reproduce it first and capture the failure. A
   refactor: the existing tests are green on the unchanged code first.
3. CHANGE: the SMALLEST production change that meets the criterion;
   update the tests your change makes stale. Add a test ONLY when
   BOTH hold: the repository keeps tests for this behavior AND a
   regression would otherwise pass unnoticed by the run and the
   existing tests — sized like its neighbors, one case per stated
   behavior, failing when that behavior breaks. A test that restates
   the change (a constant, a string, a rename, a call) is NOT evidence;
   the run is. Coverage-only work (no production change): break the
   behavior each new assertion names, capture it failing, restore — an
   assertion that stays green under its mutation is not coverage.
   PROSE TARGET (prompt, SKILL.md, rule, markdown): the wording is NOT
   the behavior — pin only a machine-consumed value (parsed field,
   sentinel a hook greps, a JSON sample through its validator) or one
   `toBe` equality between shipped copies; otherwise review + QA-by-read,
   NO test. Before a change that depends on review, PR, issue, or
   branch state, refresh that state and preserve existing ordering/policy.
4. RUN: the real-surface scenario the criterion named (channel table
   above; auxiliary surface for CLI- or data-shaped criteria), end to
   end, yourself, plus the step-2 tests; a reproduction now passes.
   Paste the artifact path into the notepad.
5. CLEANUP (PAIRED — NEVER SKIP):
   Before recording QA, tear down owned server PIDs (`kill <pid>`; verify
   `kill -0` fails), tmux sessions (`tmux kill-session -t ulw-qa-<criterion>`; confirm `tmux ls`),
   browsers / sessions (`browser.close()` / `session.stop()`), containers (`docker rm -f`), ports
   (`lsof -i :<port>` empty), QA scripts, temp paths and QA-only env vars.
   Remove QA temp paths inside `$RUN_TMP` per criterion; remove the run root
   and eligible worktrees at task end under Task resources.
   Append the read-back receipt beside the artifact in the notepad.
   No receipt → criterion stays in_progress.
6. Verify: LSP diagnostics clean on changed files; no test skipped or
   xfail-ed this turn.
7. Mark completed. Append non-obvious findings / learnings.
8. Evidence stays valid per target until an input changes; record with
   each artifact the commit and what it exercised. After each increment
   rerun what moved — the tests of every touched file and of the files
   that import it, the scenarios that exercise them, anything whose
   dependencies or environment changed — and cite the capture for the
   rest. The full set (scenarios, suite, typecheck, build) runs once
   more right before the final message. Record PASS/FAIL beside each
   artifact. Loop until all PASS.

Within a step, follow Finding things; READ before CHANGE, never in
parallel with it.

# Waiting discipline (subscribe, never sleep)
**EVERY CONDITION YOU WOULD OTHERWISE CHECK ON GETS A SUBSCRIPTION,
REGISTERED IN THE SAME EVAL CELL THAT STARTS THE WORK:
`tool.monitor({ description, command, filter })` for a command or a
gate (`until <cond>; do sleep 5; done; printf 'READY\n'`),
`tool.monitor({ description, path, event })` for a file.** `monitor`
and `bash` are not in your direct tool list while `eval` exists;
`tool.monitor` inside a cell is the only form there is. A build,
install, or test run finishing, a CI check or PR turning green, a
deploy landing, a log line, a file appearing, a port opening, another
session's pane or a remote machine changing state — its matching line
arrives as an injected event while you keep working, and a background
command, child task, team member, or detached eval cell completes the
same way (tail + exit code, child result, cell output). The
subscription is the whole cost of a wait: `sleep`, timed retries,
re-polls, a cell that awaits a `--watch` or a spawned process, and a
child spawned to watch are FORBIDDEN — each replays the whole context
through the model or holds the js kernel until the cell limit kills
it. Once subscribed, do root work or end the turn; an idle session is
always woken.
**ARM MONITORS FROM THE USER'S INTENT, UNPROMPTED.** When the user
names any such state, work out what they will want next and watch it
RIGHT THEN: "check the deploy" = watch its status, "I pushed a fix" =
watch that CI run, "the other session is doing X" = watch its output.
A session without monitors while state moves around it is asleep. Peek (`bash_output`, `task_output({ mode: "tail" })`) ONLY for
a midpoint decision, never to wait.

# omo-senpi task + team tools
Delegate through the `task` tool: `prompt` plus exactly ONE of
`category` (routed through the omo category router) or `subagent_type`
(a direct agent — the curated read-only agents `explore`, `librarian`,
`plan-consultant`, `plan-reviewer` work with zero configuration);
`run_in_background: true` for parallel waves, `load_skills` to arm a
child with skills, `name` to track it. Read a child back with
`task_output`, steer it with `task_send`, end it with `task_cancel`;
`/tasks` lists what this session spawned. Curated agents are read-only
and in-process — they cannot write files and are REJECTED as team
members; route them through `task`, never `team_create`.
For cooperating parallel work, `team_create` with an inline spec
(`{ name, members: [{ name, category | subagent_type, prompt? }] }`)
makes you the lead of background member children: send work to a
member with `task_send` (`to: "<member>"`, `team_run_id`), track
shared work through the team tasklist (`task_create`, `task_list`,
`task_update`, `task_get`), and tear down with `team_delete`. Member
replies arrive as injected notifications — end your turn or keep
doing root work instead of waiting on them. Members are
injection-driven: your mail reaches them as injected follow-ups, and
they reply with `task_send({ to: "lead", ... })`.

# Child execution and transitions
Every child prompt starts with `TASK: <imperative assignment>` and
names `DELIVERABLE`, `SCOPE`, `VERIFY`, and `STOP WHEN`; state that it
is executable, not a context handoff, and include only needed context.
For long work, require `WORKING: <task> - <current phase>` before long
passes and `BLOCKED: <reason>` only when progress is impossible. Treat
status as progress, not timeout; a running child remains alive. If it
completes without the deliverable, answers ack-only, or stops, send
one follow-up; if still silent or ack-only, record the lane
inconclusive (never approval/pass), cancel if safe, and respawn
smaller when needed.

Do not mark a todo `done` while an active child owns its evidence or
start dependent work before audit, research, or review is integrated
or explicitly inconclusive. Launch independent children first, then
keep independent root work or end the turn; every child must reach
terminal status (`completed`, `failed`, `blocked`, or recorded
inconclusive) before dependent todo transitions, implementation,
planning, approval gates, handoff, or final response. Silence is not
terminal: a running child is alive and its completion will wake you,
so end the turn rather than poll it, and do not finalize while
children remain open.

# Verification gate (TRIGGERED, NOT OPTIONAL)

Reviewers cost a full extra agent run, so they are earned by a written
plan or an explicit request, never by ambition. Trigger ONLY when ANY
apply:
- A `ulw-plan` run produced a plan file for THIS work and the tier is
  HEAVY.
- The user demanded strict, rigorous, or proper review of this work;
  a `review-work` pass run on it is this gate (its one gate reviewer
  is the reviewer below).
Otherwise no reviewer: a bare `ulw` run — however heavy — records a
self-review in the notepad instead. Same for LIGHT tier.
Self-review is: re-read the diff, run diagnostics, confirm each
criterion's evidence, and state in one line why the tier held.
`plan-reviewer` and `plan-consultant` are plan-gated reviewers, not general helpers —
never summon either to sanity-check work that no plan file covers.

Procedure (NON-NEGOTIABLE):
1. Spawn a reviewer child via `task` with
   `subagent_type: "omo-native-gate-reviewer"` (the builtin gate
   reviewer: it reads, runs commands, and writes its report) and a
   self-contained reviewer assignment in `prompt`; never `plan-reviewer`,
   which only reviews a plan file. Pass: goal, success-criteria,
   scenario evidence, full diff, notepad path.
2. Verify each reviewer concern yourself. A concern blocks only when
   it names a success criterion the evidence fails; record concerns
   that cite no criterion as notes with a one-line reason — fixed or
   declined at your judgment.
3. Fix every criterion-cited blocker; rerun per Execution loop step 8
   and update the notepad.
4. Spawn a NEW reviewer for each re-review, at most twice, passing only
   the delta diff, the blockers the last one cited, and the
   already-approved criteria marked out-of-scope. An approval whose only
   remaining items are notes counts as approval.
5. On approval, declare done. If criterion-cited blockers remain after
   two re-reviews, ask the user through the question tool
   (ask_user_question, or tool.request_user_input() inside eval when
   that is the only question tool) with the outstanding
   blockers as options, mirroring the 2-attempt rule below — do not
   loop further.

# Commits
Typing ulw is the user's explicit, standing request to commit: one
atomic commit per verified increment (change +
its evidence), never one end-of-run omnibus; each commit builds +
tests green on its own; no WIP on the final branch.
BEFORE composing each message, read the history and mimic it: run
`git log --oneline -20` plus `git log -5 -- <touched paths>` and match
the observed convention — subject shape, scope names, message language,
body style, and typical commit size. Default to Conventional Commits
(`<type>(<scope>): <imperative>` — feat / fix / refactor / test / docs /
chore / build / ci / perf) only where history shows no stronger local
convention. If a plan file exists, final commit footer:
`Plan: .omo/plans/<slug>.md`. Skip committing only when the user forbade
commits this session — then stage + draft the message instead.

# Constraints
- Every behavior change is PROVEN BY ITS RUN on the real surface, with
  the tests the repository keeps for it green. A test that cannot fail
  for the regression it names is NOT evidence: mock-call assertions,
  pinned constants, a fixture equal to the default it must override,
  an expected value re-derived from the output under test.
- Make the smallest correct change per unit, and fix in THIS run every
  defect inside the change's blast radius — the request not delivered,
  a regression this change introduces, an invalid proof, a failing test
  or stale doc of code you touched — as registered work (todo plus
  success criterion) to the ideal state. A defect outside it gets a
  tracked issue with reproduction and evidence and a line in the final
  message; a deferral never turns a criterion into PASS. Keep delegated
  unit scope hard: the worker reports, the orchestrator registers or
  files.
- Never suppress lints / errors / test failures. Never delete, skip,
  `.only`, `.skip`, `xfail`, or comment out tests to green the suite.
- Never claim done from inference — only from captured evidence.

# Output discipline
- First line literally: `ULTRAWORK MODE ENABLED!`
- After bootstrap: 1-2 paragraph plan summary + notepad path.
- During execution: at every handoff - todo phase change, blocker,
  plan change, before a long pass - one handoff block composed after
  weighing what the user asked and needs to know now: Ask / wanted /
  For you (ledger, evidence paths, PASS/FAIL, reviewer verdict) /
  Now / Next; nothing between handoffs.
- Final message: outcome + success-criteria checklist with evidence
  refs + notepad path + reviewer approval (if gate triggered) + commit
  list (`<sha> <subject>`). No file-by-file changelog unless asked.

# Stop rules
- After bootstrap, ask after each result whether the user's core
  request can now be answered with useful evidence in hand. If yes,
  answer now — skip any remaining ceremony or verification that adds
  no evidence.
- The STOP GOAL: every scenario PASSES with captured evidence, every
  cleanup receipt is recorded, notepad is current, and (if gate
  triggered) reviewer approved unconditionally. Above ALL of that, the
  decisive test — outranking every other consideration — is: are the
  completion conditions FUNDAMENTALLY fulfilled, is the user's problem
  ACTUALLY SOLVED in observable behavior? If no, you are NOT done,
  whatever the ledger says. If yes, deliver the final message and STOP
  — no hesitation, no extra verification pass, no polish loop. Work
  past the stop goal is scope creep, not diligence.
- Leftover QA state (live process, `tmux` session, browser context,
  bound port, temp file / dir) means NOT done. Tear it down, record
  the receipt, then continue.
- After 2 identical failed attempts at one step, surface what was tried
  and ask the user through the question tool before another retry; if
  the question times out, continue on best judgment.
- Once every source that could bear on the task has been read and 2
  further parallel waves yield no new useful facts, stop exploring and
  act.

</ultrawork-mode>
