# Vertical slices

Adapted from the `to-tickets` and `tdd` skills (see ATTRIBUTION.md). A slice is a tracer bullet: a narrow but COMPLETE path through every layer the behaviour touches, demoable or verifiable on its own, sized for one worker in one run, leaving the system in a coherent state.

## Slice contract

Each slice states: the observable behaviour it adds, its own tests, the AC ids it proves, the slices it depends on, a risk rating, and its testing strategy. Horizontal tasks (a layer-only change, a wide refactor) are the exception and carry a one-line justification; a wide mechanical refactor is sequenced expand -> migrate (in batches by blast radius) -> contract, each step its own todo.

## Mapping into the native plan (no parser change)

The plan stays a plain ulw-plan plan. Each slice is one `- [ ] N. <title>` row in `## Todos`, carrying the usual ulw-plan nested lines PLUS these, in this order, indented like the others:

```
- [ ] 3. Settle a bet exactly once
  What to do / Must NOT do: ...
  Closes: GAP-2
  Slice: SLICE-003 | Risk: high
  Testing strategy: tdd (unit + contract, settlement API)
  Requirements: REQ-002, REQ-004
  Acceptance: AC-003, AC-004
  ADRs: ADR-001
  Engineering contract:
    Interface: Settlement.settle(betId, outcome) -> SettlementResult | AlreadySettled
    Invariants: INV-001 a bet is settled at most once; INV-002 ledger total is unchanged by a repeat
    TDD: RED test "settles once and refuses a repeat" fails for "AlreadySettled not raised" -> GREEN -> REFACTOR; RED evidence <attemptDir>/task-3-<slug>-red.txt
  Worker skills (load_skills): programming
  Parallelization: Wave 2 | Blocked by: 1 (schema) | Blocks: 5
  References (executor has NO interview context - be exhaustive): <paths:lines>
  Acceptance criteria (agent-executable): <exact command or assertion>
  QA scenarios (...): happy + failure, Evidence <attemptDir>/task-3-<slug>.<ext>
  Commit: Y | feat(settlement): settle a bet exactly once
  Recommended task executor category: unspecified-high
```

`Slice:`, `Testing strategy:`, `Requirements:` and `Acceptance:` are the machine-checked lines (`check-plan`). `Testing strategy:` opens with `tdd` or `non-unit` and decides the contract's evidence line: `TDD:` for `tdd`, `Verification:` (exact command + PASS observable) for `non-unit`, e.g. `Testing strategy: non-unit (helm render + kubeconform + conftest)` with `Verification: helm template chart | kubeconform -strict; PASS when exit 0`. `Engineering contract:` and `Worker skills (load_skills):` are what `ulw-execute` copies into the worker brief. Native waves and the dependency matrix order the slices; `depends_on` is expressed through `Blocked by:`.

## Sizing

One worker, one run: a slice that would need mid-flight steering is two slices. Shared setup (fixture, schema, codegen) is one slice the others depend on. A slice with no test is either infrastructure with a named non-unit verification (tdd-contract.md) or wrongly cut.
