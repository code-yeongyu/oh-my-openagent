# ulw-plan-engineering: architecture and capability map

Status: implemented (branch `feat/ulw-plan-engineering`). Scope: how the engineering planning profile is layered on the existing ulw-plan engine without forking it.

## Principles applied

1. One planning engine, one execution engine. `ulw-plan-engineering` is a skill that READS `ulw-plan` and adds discipline; there is no second planner persona, scaffold, plan format, reviewer or executor.
2. `ulw-plan` itself is untouched (byte-for-byte, all three copies). The only places that learned the new name are the harness surfaces that must recognise a command: the plan gate, the Senpi tracker, the skill pointer table, the ulw keyword chain list, the skill registries, and the telemetry skill-name enum.
3. Reuse: `scripts/scaffold-plan.mjs`, `PLAN_SECTION_HEADERS`, `.omo/drafts` + `.omo/plans`, the approval gate, the review convergence contract, plan-consultant / plan-reviewer, Boulder state and ledgers via `/ulw-execute`, worker `load_skills`, the `programming` skill's test gate.
4. No runtime dependency added; the skill's script is node:-builtins only, like the scaffold.
5. Pocock material adapted, attributed, pinned (`references/ATTRIBUTION.md`, MIT, commit `8497ce434abe59d36dc159ef47d46b4f84912c4f`).

## Components

| Component | Location | Change |
| --- | --- | --- |
| Canonical skill | `packages/shared-skills/skills/ulw-plan-engineering/` | new: lean `SKILL.md`, 14 `references/*.md`, `scripts/engineering-profile.mjs` (+ test, A-E fixture) |
| Senpi ship | `omo-senpi/plugin/scripts/sync-skills.mjs` (shared pool path) | no code change; registered in `skills-sync.test.ts`, `argument-hints.test.ts`, `install/plugin-artifacts.ts`, `install-test-fixture.ts` |
| Codex ship | `omo-codex/plugin/scripts/sync-skills.mjs` (remaining shared skills) | no code change; `expectedSkills` in the sync test |
| OpenCode ship | skills-loader-core over `sharedSkillsRootPath()` | no change |
| Plan gate policy | `senpi-task/src/agents/invocation-guard.ts` | `requiresSkills` (all-of) became `requiresAnySkill` (any-of) over `PLAN_WORKFLOW_SKILLS = ["ulw-plan", "ulw-plan-engineering"]`; denials name both commands |
| Plan gate observation | `omo-senpi/src/components/task/skill-invocation-tracker.ts` | user-request pattern for the profile; the text channel is otherwise unchanged (same injected-block stripping as for `ulw-plan`, no new masking) |
| Keyword routing | `omo-senpi/src/components/skill-pointers/{index,strip-quoted-regions}.ts` | new pointer target; `plan-engineering` joins the ulw skill-word chain list (`ULW_SKILL_WORDS`, one place); the ulw-plan pointer excludes the `... engineering` continuation |
| Telemetry | `omo-senpi/src/components/telemetry/event-schemas.ts` + generated schemas | skill name added to `BUILTIN_SKILL_NAMES`; artifacts regenerated with `telemetry-schema-artifact.ts` |
| Execution | `shared-skills/skills/ulw-execute/SKILL.md` | "Engineering contract propagation" section; conditional on the todo lines, no-op for existing plans |
| Docs | `docs/guide/ulw-plan-engineering.md`, `docs/reference/ulw-plan-engineering.md`, this file | new |

## The gate decision

The plan-gated agents are spawnable only after a USER request for the ulw-plan workflow. The engineering command is such a request, so the question was where to encode "ulw-plan-engineering is the ulw-plan workflow":

- Rejected: recording `ulw-plan` in the tracker whenever the engineering command is typed. It makes the observation layer lie about what the user typed and hides the profile from the guard's messages.
- Rejected: a second gate condition set for a second workflow. There is one workflow.
- Chosen: the guard (classification data, harness-neutral) declares the workflow's entry skills and requires any one of them; the tracker (observation) records exactly the name the user typed. The guard's deny messages lead with `ulw-plan` and list both commands as the user-driven unlock.

The tracker's text channel is deliberately NOT hardened in this change: `/ulw-plan` must stay behaviourally identical, and the shapes that armed it before (a bare own-words request, a backticked or double-quoted skill name, a message opening with a `[TAG]`) keep arming both plan skills; regression tests in `skill-invocation-tracker.test.ts` pin that parity. See "Known limitations" for the masking that was considered.

## Plan format mapping

| Engineering concept | Native plan location |
| --- | --- |
| spec link / compact spec, REQ / AC / ADR index, interfaces, invariants, cross-repo graph | `## Scope` > `### Engineering contract` |
| TDD decision, RED-evidence rule | `## Verification strategy`; per slice, `Testing strategy: tdd \| non-unit` keys the executor's evidence rule (RED/GREEN vs the named `Verification:` command) |
| slice metadata (id, requirements, acceptance, ADRs, risk, testing strategy), engineering contract block, worker skills | nested lines of each `- [ ] N.` todo |
| dependencies (`depends_on`) | `Blocked by:` / dependency matrix |
| REQ -> AC -> slice -> evidence | `## Success criteria` > `### Traceability` |

The scaffold was not extended: adding sections would have changed `PLAN_SECTION_HEADERS` in three hand-mirrored copies and the `full-workflow.md` list they are pinned to, for content the planner fills into existing sections anyway. The deterministic part that was worth owning is the validator (`check-plan`), which enforces the mapping on the real plan text.

## Capability map

| Capability | OmO already has | Pocock adds | Resolution in this profile |
| --- | --- | --- | --- |
| Explore-first planning, approval gate, decision-complete plan | ulw-plan | - | reused as is |
| Interview | ulw-plan CLEAR route, stance calibration | grilling: design tree, frontier, recommended answer, facts-vs-decisions | adapted into `grilling.md` (one question at a time, five-part question, ownership) inside ulw-plan's routing |
| Domain language | - (glossary conventions in some repos) | domain-modeling: glossary challenge, canonical terms, scenario stress tests, ADR tests | adapted; artifacts as ledger rows, persisted by todos |
| Module / interface design | `programming` skill axioms (deep modules, decisions in the core) | codebase-design vocabulary (module, interface, seam, depth, adapter) | adapted into `interface-adr-templates.md`; contract template added |
| Spec | plan `## Scope` (IS / GAP rows, Must have / Must NOT have) | to-spec synthesis template | adapted with stable ids; traceability to slices and evidence is new |
| Work breakdown | plan todos, waves, dependency matrix | to-tickets vertical slices, blocking edges, expand-contract | adapted; slices mapped into todos, never a new artifact |
| TDD | `programming` testing gate and junk-test classes; ulw-execute test rules | tdd: red before green, seams, anti-patterns | adapted as a plan-level contract and an ulw-execute brief requirement; the worker loads `programming` |
| Review | plan-consultant, plan-reviewer, convergence contract, hyperplan, advisory lanes | code-review two-axis review | adapted into the 14-dimension checklist and severity classes; reviewers and rounds reused |
| Handoff | ulw-plan execution handoff, ulw-execute worker briefs | handoff: reference artifacts, don't duplicate | adapted into `handoff-contract.md` + the ulw-execute propagation section |
| Persistent memory | `.omo/drafts`, `.omo/plans`, memory skills | - | engineering ledger + spec under `.omo/`; glossary / ADRs to the repo by todos |
| Tickets / tracker | `github` skill | to-tickets publication | opt-in, tracker-agnostic, after approval only |
| Profiles | ulw-execute `--light` | - | new: light / standard / strict / critical with a deterministic selector |

## Install and migration notes

- No configuration change. The skill ships with the plugin bundles like every shared skill; existing `disabled_skills` handling applies to the name `ulw-plan-engineering`.
- Existing plans, drafts, Boulder state and ledgers are unaffected: ulw-execute's new section is conditional on todo lines that only this profile writes.
- Senpi: the tracked extension bundles must be rebuilt (`bun run build:senpi-plugin`) because the tracker and pointer sources changed; `skills-sync.test.ts` needs `plugin/scripts/sync-skills.mjs` to have run.
- Telemetry: `BUILTIN_SKILL_NAMES` gained a value; the generated schema artifacts and `docs/reference/senpi-telemetry.md` were regenerated with `bun packages/omo-senpi/scripts/telemetry-schema-artifact.ts`.

## Known limitations

- The tracker's user-request text channel matches a plan skill name inside quotes, inline code or a message that opens with a `[TAG]` - the same behaviour `/ulw-plan` has had. Masking those spans with `stripQuotedSpans` (the mask the skill pointers and ultrawork use) was tried and reverted because it also silenced genuine requests (`run \`ulw-plan\` for this`, `[BUG] make a plan first ...`); a narrower hardening is a possible follow-up, outside this change.
- The skill pointer for `ulw plan engineering` fires on the spaced spelling wherever it appears, so a prompt such as "ulw plan engineering tasks for docs" (meaning: plan the engineering tasks) selects the engineering pointer rather than ulw-plan's. Accepted: the pointer is conditional ("if the user is asking to run ..."), the engineering skill reads ulw-plan and plans the same work, and the alternatives (dropping the spaced form, or a noun-continuation heuristic) either break keyword consistency with `ulw loop` / `ulw research` or are not small.

- Argument text reaches the skill as prose; the profile flag is parsed by the skill's script when the model runs it, not by harness code (no harness parses skill arguments today).
- The announcement and the phase order are prompt contracts, verified by review and QA-by-read, not by a text-pinning test (repo rule).
- The independent review pass for critical plans depends on what the harness offers (advisory categories, hyperplan on Senpi); where none exists the skill records the limitation in the brief instead of claiming a review.
