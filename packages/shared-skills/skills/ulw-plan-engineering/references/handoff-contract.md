# Handoff to ulw-execute

The plan is handed off exactly as ulw-plan hands off (`Execution handoff` shape in `../ulw-plan/references/full-workflow.md`): the plan path, `/ulw-execute <slug>`, and the stop. This profile only guarantees that what the worker receives preserves the engineering discipline.

## What every todo carries (so the worker brief can carry it)

- `Slice:`, `Requirements:`, `Acceptance:`, `ADRs:` - the ids the worker's evidence must name.
- `Engineering contract:` - the interface, the invariants, the TDD line (RED test, expected failure reason, RED evidence path), and any verification requirement specific to the slice (migration rehearsal, render + policy test, contract test).
- `Worker skills (load_skills):` - at least `programming` for any code slice (its testing gate is the test-quality contract); add `frontend` / `visual-qa` for UI slices, `git` for git operations, `github` for PR work, exactly as ulw-execute's router expects.
- `Recommended task executor category:` - ulw-plan's line, unchanged.

## What ulw-execute does with it (backward-compatible extension)

When a todo carries an `Engineering contract:` block, ulw-execute copies it verbatim into the worker brief's constraints, passes the `Worker skills (load_skills)` names as `load_skills` (or names them in the brief on a harness without that parameter), and requires the RED evidence before the GREEN evidence in the completion contract. A plan without these lines runs exactly as before.

## Before handing off

1. `check-plan` passes (every slice carries its ids; every REQ and AC is defined and covered; the traceability table is complete).
2. ulw-plan's structural self-check passes (column-zero rows, grammar, sections, executor category per row).
3. The ledger records: profile, classification, decisions, proposed glossary / ADR entries and the todos that persist them, review receipts, and the handoff line.
4. The human part of the plan (`## TL;DR (For humans)`) is filled last, in plain language, with no ids or paths.

Approval of the plan is not authorization to implement: the planner stops after the handoff line, and execution starts only when the user runs `/ulw-execute`.
