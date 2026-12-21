# Handoff to ulw-execute

The plan is handed off exactly as ulw-plan hands off (`Execution handoff` shape in `../ulw-plan/references/full-workflow.md`): the plan path, `/ulw-execute <slug>`, and the stop. This profile only guarantees that what the worker receives preserves the engineering discipline.

## What every todo carries (so the worker brief can carry it)

- `Slice:`, `Requirements:`, `Acceptance:`, `ADRs:` - the ids the worker's evidence must name.
- `Testing strategy:` - opens with `tdd` or `non-unit`; it is the field the executor keys the evidence rule on.
- `Engineering contract:` - the interface, the invariants, and the evidence line the strategy names: `TDD:` (RED test, expected failure reason, RED evidence path) for `tdd`, `Verification:` (exact command and the observable that decides PASS) for `non-unit`; plus any further verification specific to the slice.
- `Worker skills (load_skills):` - at least `programming` for any code slice (its testing gate is the test-quality contract); add `frontend` / `visual-qa` for UI slices, `git` for git operations, `github` for PR work, exactly as ulw-execute's router expects.
- `Recommended task executor category:` - ulw-plan's line, unchanged.

## What ulw-execute does with it (backward-compatible extension)

When a todo carries an `Engineering contract:` block, ulw-execute copies it verbatim into the worker brief's constraints, passes the `Worker skills (load_skills)` names as `load_skills` (or names them in the brief on a harness without that parameter), and keys the completion contract on `Testing strategy:`: a `tdd` slice must show RED evidence before GREEN; a `non-unit` slice must show the `Verification:` command's output meeting its named observable, with no RED demanded (a docs build or a config smoke can pass before and after). A plan without these lines runs exactly as before.

## Before handing off

1. `check-plan` passes (every slice carries its ids and a `Testing strategy:` whose contract line exists; every active REQ and AC is defined, delivered and has a Traceability table row naming existing todos; no todo or row references a withdrawn id).
2. ulw-plan's structural self-check passes (column-zero rows, grammar, sections, executor category per row).
3. The ledger records: profile, classification, decisions, proposed glossary / ADR entries and the todos that persist them, review receipts, and the handoff line.
4. The human part of the plan (`## TL;DR (For humans)`) is filled last, in plain language, with no ids or paths.

Approval of the plan is not authorization to implement: the planner stops after the handoff line, and execution starts only when the user runs `/ulw-execute`.
