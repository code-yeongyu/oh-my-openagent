# Phases - the engineering profile inside ulw-plan's frame

Read one reference at the phase that needs it; do not preload the set. ulw-plan's own phases (Classify, Ground, Route, Approval gate, Generate, Deliver) stay in force; the rows below say what this profile adds at each point and which reference carries the detail.

| # | Phase | Adds | Loads | ulw-plan gate it sits inside |
| --- | --- | --- | --- | --- |
| 0 | Context restoration | Repository engineering memory read first: AGENTS.md, README, CONTEXT.md, GLOSSARY.md (or GLOSSARY-MAP.md), ARCHITECTURE.md, docs/adr, docs/specs, docs/architecture, test layout, CI config, API / DB / event schemas, dependency manifests, prior `.omo/plans` and `.omo/drafts`, the engineering ledger of this slug. Existing names win over new ones. On resume the ledger decides what is already settled. Stale or contradictory docs become Conflict rows with both sources cited. | `ledger-format.md` | Ground (before any question) |
| 1 | Intent classification | Work type (bug, feature, refactor, architecture, infra, security, cross-repo, migration, research, tech-debt), complexity (trivial, small, medium, large, strategic), risk (low, medium, high, critical), certainty (clear, partial, ambiguous). Run `scripts/engineering-profile.mjs resolve` with them; announce intent verdict + profile in one line. | `profiles.md` | Classify + Route |
| 2 | Parallel exploration | ulw-plan's explore / librarian lanes, plus the advisory lanes ulw-plan sanctions where available. Sort every finding into Verified facts (path:lines or URL), Inferred (from what), Assumptions (to confirm or default), Conflicts (source A vs source B), Unresolved. Never ask the user what the repository answers. | - | Ground |
| 3 | Engineering grilling | Only the forks exploration could not settle. One consequential question at a time (a batched round only when the user asks for it); each question carries Question / Why it matters / Alternatives / Recommended decision / Trade-offs; ownership tagged agent-owned, human-owned or policy-owned. Coverage list in the reference. | `grilling.md` | Route: CLEAR interviews, UNCLEAR adopts announced defaults (ulw-plan rule unchanged) |
| 4 | Domain modeling | Terminology conflict detection against the repo's glossary and code; canonical terms; proposed glossary and ADR entries recorded in the ledger as planning artifacts; plan todos persist them to the repository. | `domain-modeling.md` | Ground / interview |
| 5 | Architecture and interfaces | Deep modules, information hiding, coupling, dependency direction, testability, seams. Interface contracts (applicable fields only). ADRs only for decisions that are hard to reverse, surprising without context and the result of a real trade-off. | `interface-adr-templates.md` | Before the brief |
| 6 | Behavioural spec | Stable ids: REQ-nnn (requirement), AC-nnn (acceptance criterion), ADR-nnn (decision). Medium+ complexity writes `.omo/specs/<slug>.md`; small embeds the compact spec in `## Scope > ### Engineering contract`. | `spec-template.md` | Before the brief |
| 7 | Vertical slices | SLICE-nnn, each an observable behaviour with its own tests, AC, dependencies, sized for one worker, leaving the system coherent. Mapped INTO native plan todos; horizontal tasks justified in one line. | `vertical-slicing.md` | Generate (after approval) |
| 8 | Dependencies, risk, TDD contract | Dependency matrix per ulw-plan; risk per slice; RED / GREEN / REFACTOR contract per testable slice; non-unit alternatives for infra, docs, config, migrations; banned anti-patterns. | `tdd-contract.md` | Generate |
| 9 | Adversarial review | ulw-plan's plan-consultant / plan-reviewer lifecycle and convergence contract, with the 14-dimension engineering checklist handed to the reviewer as review input. Critical adds an independent pass. | `review-checklist.md` | After the plan file exists (plan gate open) |
| 10 | Engineering brief and approval | Brief: Problem, Solution, Domain decisions, Architecture decisions, Slices, Trade-offs, Risks, Testing, Scope, Unresolved. Then ulw-plan's approval gate verbatim. After the okay: the native scaffold writes `.omo/plans/<slug>.md`, todos are appended, `check-plan` passes. | this file | Approval gate -> Generate |
| 11 | Handoff | ulw-plan's execution-handoff shape, naming `/ulw-execute <slug>`; every todo carries its engineering contract and worker skills. | `handoff-contract.md` | Deliver |

## Phase 10 - the engineering brief (shape)

Present it under ulw-plan's approval brief; one screen, no file paths in the human part.

1. **Problem** - who hurts, how, evidence.
2. **Solution** - the observable end state, in the domain's terms.
3. **Domain decisions** - canonical terms fixed, conflicts resolved, glossary / ADR entries proposed.
4. **Architecture decisions** - modules, seams, dependency direction, ADR-nnn titles.
5. **Slices** - SLICE-nnn list with one-line behaviour each and the dependency order.
6. **Trade-offs** - what was given up and why.
7. **Risks** - with the mitigation or the test that bounds each.
8. **Testing** - the TDD contract summary and the non-unit verification per slice class.
9. **Scope** - Must have / Must NOT have (ulw-plan's guardrail).
10. **Unresolved** - every open human-owned decision; one that affects correctness blocks approval and is asked now.

## Phase 0 and resume rule

A session that reopens on this slug reads, in order: the engineering ledger, ulw-plan's draft, the spec, the plan. Whatever those record as resolved is not asked again; whatever they record as open is the only question backlog.
