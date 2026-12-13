# Domain modeling (pragmatic DDD)

Adapted from the `domain-modeling` skill (see ATTRIBUTION.md). Build and sharpen the project's domain model while planning; write down what crystallises as planning artifacts, and let the plan carry it into the repository.

## Where the repo keeps its model

Look for `GLOSSARY.md` (one bounded context) or `GLOSSARY-MAP.md` (several, each with its own glossary) and `docs/adr/` (or the repo's existing ADR location). Use what exists; propose a new file only when none exists, and then in the plan as a todo, never by writing product docs during planning.

## During exploration and grilling

- **Challenge against the glossary.** A term the user or the code uses in conflict with the glossary is called out at once: "The glossary defines X as A; this request uses it as B. Which is it?"
- **Sharpen fuzzy language.** Overloaded words (account, user, order, job, release, environment) get one canonical term each; the alternatives are recorded as rejected synonyms.
- **Stress-test relationships with scenarios.** Invent concrete edge cases that force precision at the boundaries (a bet settled twice, a release promoted while a migration runs, a contract consumer two versions behind).
- **Cross-reference with code.** When the stated behaviour and the code disagree, that is a Conflict row with both sources cited, and a question when it matters.
- **Terminology conflict detection** is explicit: a table of term -> meaning in glossary -> meaning in code -> meaning in request, with the resolution.

## Artifacts (temporary, in the ledger)

```
### Proposed glossary entries
| Term | Definition (no implementation detail) | Rejected synonyms | Source |

### Proposed ADRs
| ADR id | Title | Why an ADR (hard to reverse / surprising / real trade-off) |
```

Only offer an ADR when all three hold: hard to reverse, surprising without context, the result of a real trade-off. Otherwise the decision is a ledger row, not an ADR.

## Persisting (durable, by the plan)

The plan includes todos that write the accepted glossary entries and ADRs into the repository's own locations (`GLOSSARY.md`, `docs/adr/NNNN-<slug>.md`, `CONTEXT.md`, or the existing equivalents), using the repository's existing format when one exists and `interface-adr-templates.md` otherwise. A glossary never holds implementation details; an ADR never restates the spec.
