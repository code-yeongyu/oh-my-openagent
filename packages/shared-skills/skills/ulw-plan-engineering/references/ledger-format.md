# Engineering ledger - `.omo/drafts/<slug>.engineering.md`

Compaction-safe, resume-first. Written with the harness's edit tools (planning artifacts under `.omo/` only), updated the moment something is resolved, read before anything else on resume. ulw-plan's draft (`.omo/drafts/<slug>.md`) keeps intent, review state and the approval gate; this file keeps the engineering state.

```
---
slug: <slug>
profile: light | standard | strict | critical
profile_source: flag | auto | confirmed-downgrade
classification: { work_type: <type>, complexity: <c>, risk: <r>, certainty: <k> }
spec: .omo/specs/<slug>.md | embedded
status: exploring | grilling | modeling | designing | specifying | slicing | reviewing | awaiting-approval | planned
---

# Engineering ledger: <slug>

## Context restored
<!-- file | what it settles | read at -->

## Findings
### Verified facts
<!-- F-n | statement | source path:lines or URL -->
### Inferred
<!-- I-n | statement | inferred from F-ids -->
### Assumptions
<!-- A-n | statement | default adopted? | confirmed by -->
### Conflicts
<!-- C-n | source A says | source B says | resolution or open -->
### Unresolved
<!-- U-n | question | owner | blocks approval? -->

## Decisions
<!-- D-n | question | decision | owner: agent/human/policy | source: user/default/policy | consequence -->

## Terminology
<!-- term | glossary | code | request | resolution -->

## Proposed glossary entries
<!-- term | definition | rejected synonyms | persisted by todo -->

## Proposed ADRs
<!-- ADR-nnn | title | status | persisted by todo -->

## Interface contracts
<!-- module | contract summary | spec section -->

## Slices
<!-- SLICE-nnn | behaviour | REQ ids | AC ids | risk | depends_on -->

## Review ledger
<!-- round | reviewer | findings (severity, verified/subjective) | closed | receipt -->

## Resume notes
<!-- what to do next; the only question backlog is Unresolved above -->
```

Rules: never delete a row (mark it withdrawn); never re-ask a Decision; a Conflict stays until a source is fixed or a decision picks one; stale docs are Conflicts with both sources cited; the ledger is temporary (it is a planning artifact), the glossary and ADRs it proposes become durable only through plan todos.
