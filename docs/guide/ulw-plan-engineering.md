# Plan with engineering discipline: `/ulw-plan-engineering`

`/ulw-plan-engineering` is `/ulw-plan` with an engineering profile on top. Same planner, same approval gate, same plan file, same `/ulw-execute` handoff; what changes is how much engineering rigour the plan has to carry before you are asked to approve it.

Use it when the work touches money, data, contracts other repositories depend on, infrastructure, or anything you would want a spec and a test strategy for before a line of code moves. For a quick fix, `ulw` is still the right tool; for a plan without the engineering ceremony, `/ulw-plan`.

## Running it

```text
/ulw-plan-engineering [--light|--standard|--strict|--critical] <what you want>
```

The first visible line of the reply is `ULW-PLAN-ENGINEERING MODE ENABLED!`, followed by the planner's contract: it will not implement anything, approval only authorizes writing the plan, and execution starts separately with `/ulw-execute`.

Then, in order:

1. **Context restoration** - the repository's own engineering memory is read first (AGENTS.md, README, GLOSSARY.md, docs/adr, docs/specs, tests, CI, schemas, earlier plans and the engineering ledger of this slug). Nothing already recorded is asked again.
2. **Classification and profile** - work type, complexity, risk and certainty are classified and announced beside the intent verdict, together with the profile they select.
3. **Exploration** - parallel read-only research; findings sorted into verified facts, inferences, assumptions, conflicts and open items, each with its source.
4. **Engineering grilling** - one consequential question at a time, each with why it matters, the alternatives, a recommended decision and the trade-offs. Facts are looked up, never asked; only decisions reach you.
5. **Domain model, architecture, spec** - canonical terms, interface contracts, ADRs where a decision deserves one, and a spec with stable ids (`REQ-001`, `AC-001`, `ADR-001`).
6. **Engineering brief and approval** - problem, solution, domain and architecture decisions, slices, trade-offs, risks, testing, scope and unresolved items. You say okay; only then is the plan file written.
7. **Plan and handoff** - the plan is the ordinary `.omo/plans/<slug>.md`, each todo a vertical slice with its ids, interface, invariants, a TDD line and the worker skills. Run `/ulw-execute <slug>` to execute it.

## Profiles

| Profile | Picked automatically when | What it adds |
| --- | --- | --- |
| `--light` | small change, low risk, clear intent | the regression test and the terminology check; spec embedded in the plan |
| `--standard` | everything in between | full grilling coverage, domain model, interface contracts for changed interfaces, spec by size |
| `--strict` | high risk, large scope, or architecture / infra / migration / security / cross-repo work | standalone spec, contract per touched interface, ADRs, review required with a MAJOR finding blocking approval |
| `--critical` | critical risk, or high risk on strategic, security or migration work | everything in strict plus threat model, data integrity, recovery, rollback, migration safety, observability and integration risk, and one additional independent review pass |

A typed flag wins, with one exception: when the classification says critical and you asked for less, the planner keeps critical and asks you to confirm the downgrade explicitly. It never downgrades on its own.

## What you get

- `.omo/drafts/<slug>.md` - ulw-plan's draft (intent, review state, approval gate).
- `.omo/drafts/<slug>.engineering.md` - the engineering ledger: findings, decisions with their owner, terminology, proposed glossary and ADR entries, slices, review rounds. Compaction-safe; a resumed session reads it first.
- `.omo/specs/<slug>.md` - the spec, for medium or larger work (small work embeds a compact spec in the plan).
- `.omo/plans/<slug>.md` - the plan, in the native format, with an `### Engineering contract` section and a `### Traceability` table.

Glossary entries and ADRs the planner proposes are written into the repository by plan todos during execution, never by the planner itself.

## Review

The plan gets ulw-plan's review (plan-consultant gap analysis where the harness has it, plan-reviewer rounds with the usual convergence bounds). The engineering profile hands the reviewer a 14-point checklist (requirements, domain consistency, architecture, interfaces, slices, testability, traceability, dependencies, security, operational safety, backward compatibility, failure handling, unnecessary complexity, feasibility) and classifies findings as BLOCKER / MAJOR / MINOR / SUGGESTION. Critical plans also get an independent review pass.

The reviewers open under the same rule as for `/ulw-plan`: you asked for the workflow yourself (typing `/ulw-plan-engineering` counts), a plan file was touched this session, and `/ulw-execute` has not run.

## What it never does

No product-code edits, no implementation workers, no deploys, no destructive operations, and no issues or tickets published to a tracker unless you explicitly authorize it. Approving the plan is not authorizing implementation; `/ulw-execute` is.

See also: [Orchestration](./orchestration.md), the [command reference](../reference/ulw-plan-engineering.md), and the [architecture note](../design/ulw-plan-engineering-architecture.md).
