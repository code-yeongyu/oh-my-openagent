# Profiles

The profile scales ceremony to risk. It never removes a ulw-plan gate; it decides how much of THIS profile's discipline is mandatory. `scripts/engineering-profile.mjs resolve` computes it; the table is the human-readable statement of the same rules.

## Auto-selection (default when no flag is typed)

| Auto profile | Selected when |
| --- | --- |
| critical | risk is critical; or risk is high and complexity is strategic; or work type is security or migration with risk high |
| strict | risk is high; or complexity is large or strategic; or work type is architecture, infra, cross-repo, migration or security |
| light | complexity is trivial or small AND risk is low AND certainty is clear |
| standard | everything else |

Flag precedence: a typed flag wins over auto EXCEPT a downgrade from an auto `critical`, which needs the user's explicit confirmation (the script answers `downgrade_requires_confirmation: true`; rerun with `--confirm-downgrade` after the yes). A typed `--critical` is never lowered. Upgrades (a flag stricter than auto) always apply.

## What each profile includes

| Element | light | standard | strict | critical |
| --- | --- | --- | --- | --- |
| Context restoration (Phase 0) | yes | yes | yes | yes |
| Exploration findings split (Verified / Inferred / Assumptions / Conflicts / Unresolved) | compact | yes | yes | yes |
| Engineering grilling | only forks that block correctness | full coverage list | full coverage list + must-never-happen probing | full + threat model prompts |
| Domain modeling | terminology check only | yes | yes + glossary / ADR proposals | yes + invariant catalogue |
| Interface contracts | only for a new or changed public interface | changed interfaces | every touched interface | every touched interface + failure and concurrency fields mandatory |
| ADRs | none unless the three ADR tests pass | sparingly | for each significant decision | for each significant decision + reversibility and rollback stated |
| Spec | compact spec embedded in the plan | compact or standalone by size (medium+ standalone) | standalone `.omo/specs/<slug>.md` | standalone, with Security, Ops, Failure scenarios, Data integrity, Recovery, Rollback, Migration safety, Observability, Integration risk sections mandatory |
| Vertical slices | 1-3 slices, tests included | yes | yes, each with a risk rating | yes, each with a risk rating and a rollback note |
| TDD contract | RED/GREEN for the regression test | per testable slice | per testable slice + non-unit alternatives named | per slice + migration rehearsal / dry run / contract tests where applicable |
| Review | ulw-plan's default review policy | ulw-plan's default review policy with the engineering checklist | review required; checklist mandatory; a MAJOR blocks approval | review required; checklist mandatory; a MAJOR blocks; one additional independent review pass (see review-checklist.md) |
| Ledger | yes | yes | yes | yes |
| Issue publication | opt-in | opt-in | opt-in | opt-in |

## Critical additions (always, never optional)

Threat model (assets, actors, entry points, mitigations), data integrity (invariants and how each is checked), recovery (what restores a consistent state after partial execution), rollback (how the change is undone and how data written in between is handled), migration safety (expand - migrate - contract ordering, rehearsal), observability (logs, metrics, traces that prove the behaviour in production), integration risk (every external dependency's failure mode and the behaviour under it).

## Announcing the profile

One line, beside ulw-plan's intent verdict:

> Profile: **strict** (auto: risk high, work type migration). Intent: **CLEAR**, review required.

If the user typed a flag:

> Profile: **critical** (requested with --critical; auto would be strict). Intent: ...

If a downgrade needs confirmation:

> Profile: **critical** (auto; you asked for --light). Critical never downgrades silently - confirm the downgrade explicitly, or I keep the critical profile.
