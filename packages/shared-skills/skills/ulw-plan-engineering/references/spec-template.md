# Behavioural spec

Adapted from the `to-spec` skill (see ATTRIBUTION.md): synthesis of what exploration and grilling settled, in the domain's vocabulary, respecting existing ADRs. No file paths or code in the spec body (they go stale); the plan carries paths.

## Where it lives

- Medium, large or strategic complexity: standalone `.omo/specs/<slug>.md`, linked from the plan's `### Engineering contract`.
- Trivial or small: the compact form (Problem, Objective, Rules, FR, AC, Non-goals) embedded directly in the plan's `### Engineering contract`.

## Stable ids

`REQ-nnn` requirement, `AC-nnn` acceptance criterion, `ADR-nnn` decision, `SLICE-nnn` slice. Three digits, zero-padded, never renumbered once written; a dropped item is marked `(withdrawn)` on its definition line (`- REQ-002: obsolete page (withdrawn)`, `- AC-002 (REQ-002): obsolete acceptance (withdrawn)`), not deleted. A withdrawn id is history: it needs no delivering todo and no Traceability row, and `check-plan` reports an error when a todo or a Traceability row still references it, because the executor would deliver a dropped item. Every AC names the REQ ids it proves; every slice names the REQ and AC ids it delivers; the traceability table in the plan closes the loop and `scripts/engineering-profile.mjs check-plan` verifies it.

## Template

```
# Spec: <slug>

## Problem
## Objective
## Users and actors
## Current behaviour
## Desired behaviour
## Scope
## Non-goals
## Terminology
<canonical terms used below; conflicts resolved in the ledger>

## Rules (domain invariants)
- INV-001: <always true>

## Functional requirements
- REQ-001: <one testable sentence; who, what, under which condition>

## Non-functional requirements
- REQ-1xx: <latency, throughput, availability, security, compatibility, operability - measurable>

## Acceptance criteria
- AC-001 (REQ-001): Given <state> when <action> then <observable outcome>

## Failure scenarios
- <dependency down / slow / wrong, partial execution, retry, concurrency> -> <required behaviour> (AC ids)

## Security
## Operations
<deploy, config, migration, observability, rollback>

## Decisions
- ADR-001: <title> (status)

## Risks
| Risk | Likelihood | Impact | Mitigation / bounding test |

## Open items
<human-owned decisions still open; one that affects correctness blocks approval>
```

Critical profile adds mandatory sections: Threat model, Data integrity, Recovery, Rollback, Migration safety, Observability, Integration risk (see profiles.md).
