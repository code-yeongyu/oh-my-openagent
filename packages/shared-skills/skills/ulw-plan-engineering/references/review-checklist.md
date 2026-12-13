# Adversarial review - the engineering checklist

This profile does not add a reviewer. It feeds ulw-plan's existing reviewer lifecycle (plan-consultant gap analysis where the harness ships it, plan-reviewer rounds, the bounded convergence contract in `../ulw-plan/references/full-workflow.md`) with an engineering checklist as review input, and it classifies findings. Dispatch happens exactly where ulw-plan dispatches it: after the plan file exists, with the plan gate open; a bare `ulw` run or the `/ulw-execute` bootstrap path never summons the reviewers.

## The 14 dimensions (paste into the reviewer's review inputs)

1. Requirement completeness - every REQ traceable to a slice and an AC; no silent requirement.
2. Domain consistency - terms match the glossary and the code; no overloaded word left.
3. Architecture - deep modules, dependency direction, no new seam without two adapters.
4. Interfaces - every touched interface has a contract; invariants and failure behaviour stated.
5. Slice quality - vertical, demoable, one worker per slice, dependencies real.
6. Testability - every slice has a RED test or a named non-unit verification at a real seam.
7. Traceability - REQ -> AC -> slice -> evidence closes; `check-plan` passes.
8. Dependencies - the dependency matrix is complete and every edge has a reason.
9. Security - trust boundaries, input parsing, secrets, authorization; critical: threat model present.
10. Operational safety - deploy order, config, migration, rollback, observability.
11. Backward compatibility - existing callers, data, configs and plans keep working; expand-contract where needed.
12. Failure handling - dependency failure, partial execution, retries, concurrency each have a required behaviour.
13. Unnecessary complexity - anything the spec does not need (speculative generality, extra seams, extra abstractions).
14. Feasibility - the plan is executable by a worker with no interview context; sizes and categories are realistic.

## Findings

| Severity | Meaning | Effect |
| --- | --- | --- |
| BLOCKER | the plan would deliver wrong or unsafe behaviour, or cannot be executed as written | blocks approval in every profile |
| MAJOR | a requirement, contract or verification is missing or wrong but the plan is otherwise executable | blocks approval in strict and critical; a non-blocking note in light and standard |
| MINOR | a quality gap that does not change behaviour | note |
| SUGGESTION | an alternative worth recording | note |

Each finding is tagged **verified** (the reviewer cites the plan line, the code or the doc that proves it) or **subjective** (a judgement call). Only verified BLOCKER and, in strict/critical, verified MAJOR findings are blocker-eligible under ulw-plan's convergence rule; subjective findings become notes or ledger rows.

## Rounds and convergence

Exactly ulw-plan's: a further round only while the previous one raised a new blocker-eligible finding or closed a ledger blocker; stop on a round that does neither and still does not approve; hard ceiling at the review round limit the draft records; receipts, plan SHA validation and the convergence ledger as ulw-plan specifies.

## Critical and high-risk: the strongest independent review the harness supports

In addition to the plan-reviewer rounds, one independent pass with fresh context reviews the plan against the 14 dimensions: on a harness with advisory categories, an `architect` (or `ultrabrain`) advisory lane in read-only mode, prompted with TASK / DELIVERABLE / SCOPE / VERIFY / STOP WHEN and the checklist; on a harness that ships `hyperplan`, offer the user a hyperplan cross-critique of the brief before approval. Its findings enter the same ledger and the same severity rules. Where no independent reviewer exists, record that limitation in the brief's Unresolved section rather than claiming an independent review.
