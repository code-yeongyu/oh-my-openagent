# `/ulw-plan-engineering` reference

<!-- sources: packages/shared-skills/skills/ulw-plan-engineering/SKILL.md, packages/shared-skills/skills/ulw-plan-engineering/scripts/engineering-profile.mjs, packages/senpi-task/src/agents/invocation-guard.ts, packages/omo-senpi/src/components/task/skill-invocation-tracker.ts, packages/omo-senpi/src/components/skill-pointers/index.ts, packages/shared-skills/skills/ulw-execute/SKILL.md -->

## Command

```text
/ulw-plan-engineering [--light|--standard|--strict|--critical] <planning-request>
```

| Harness | Invocation | Mechanism |
| --- | --- | --- |
| OmO Native / Senpi | `/ulw-plan-engineering ...` or `/skill:ulw-plan-engineering ...` | bare skill command rewritten to `/skill:` by the skill-commands component; skill shipped from the shared pool by `plugin/scripts/sync-skills.mjs` |
| Codex (lazycodex) | the `ulw-plan-engineering` skill (`(OmO) ulw-plan-engineering` in the picker) | copied by `omo-codex/plugin/scripts/sync-skills.mjs` with the Codex compatibility section and `agents/openai.yaml` |
| OpenCode | `skill(name="ulw-plan-engineering")` or naming it in the prompt | loaded from `@oh-my-opencode/shared-skills` by skills-loader-core |

Keyword recognition (Senpi): `ulw plan engineering` / `ulw-plan-engineering` in a prompt injects the `omo-ulw-plan-engineering:skill-pointer` message; the plain `ulw-plan` pointer does not fire on it. The spaced spelling is taken wherever it appears, so "ulw plan engineering tasks for docs" selects the engineering pointer (accepted; see the architecture note's limitations). The name counts as a ulw keyword for ultrawork arming exactly like `ulw-plan` does, and the same quoting, code, relay and negation rules apply (`docs/guide/keywords.md`).

## Announcement

The first user-visible line of the activating turn is exactly `ULW-PLAN-ENGINEERING MODE ENABLED!` (after `ULTRAWORK MODE ENABLED!` when ultrawork is active). It replaces ulw-plan's `ULW-PLAN MODE ENABLED!`.

## Profile flag parser

`scripts/engineering-profile.mjs` (zero dependencies, Node or Bun):

```text
node <skill-root>/scripts/engineering-profile.mjs resolve --args "<typed text>" \
  [--work-type T --complexity C --risk R --certainty K] [--confirm-downgrade]
```

- Flags: any standalone `--light`, `--standard`, `--strict`, `--critical` token in the text; two different flags are an error; everything else is `intent`.
- Vocabulary: work type `bug | feature | refactor | architecture | infra | security | cross-repo | migration | research | tech-debt`; complexity `trivial | small | medium | large | strategic`; risk `low | medium | high | critical`; certainty `clear | partial | ambiguous`.
- Auto profile: critical when risk is critical, or risk high with strategic complexity or security/migration work; strict when risk is high, complexity large/strategic, or work type architecture/infra/cross-repo/migration/security; light when trivial/small + low + clear; otherwise standard.
- Resolution: flag wins; a downgrade from an auto critical returns `downgrade_requires_confirmation: true` and keeps `critical` until `--confirm-downgrade` (source `confirmed-downgrade`); `--critical` is never lowered.
- Output: one JSON object `{ profile, source, requested, auto, intent, classification[, downgrade_requires_confirmation] }`.

## Traceability validator

```text
node <skill-root>/scripts/engineering-profile.mjs check-plan .omo/plans/<slug>.md [--spec .omo/specs/<slug>.md]
```

Checks, on the native plan format: every `- [ ] N.` row under `## Todos` carries `Slice: SLICE-nnn` (unique), `Testing strategy:` opening with `tdd` or `non-unit` (and the matching `TDD:` / `Verification:` line inside its `Engineering contract:` block), `Requirements:` with REQ ids, `Acceptance:` with AC ids, an `Engineering contract:` block and a `Worker skills (load_skills):` line; every REQ/AC named is defined (`- REQ-001:` / `- AC-001 (...)` / table rows) in `## Scope` or the spec; every active REQ/AC is delivered by a todo; the `### Traceability` subsection of `## Success criteria` is parsed as a table with a todo column, and every active REQ and AC needs a row there whose todo(s) exist in `## Todos` (prose mentions trace nothing); an id marked `(withdrawn)` on its definition line is history, carries no obligation, and is an error when a todo or a row still references it; with `--spec`, every `ADR-nnn` an `ADRs:` line names is defined in the spec (`- ADR-001:`, a table row or a heading). A field nested deeper than the todo's own lines (inside the `Engineering contract:` block) never counts as the todo's field. Exit 0 when `ok`, 1 otherwise, 2 on usage errors. A plain ulw-plan plan is reported as "not an engineering plan" rather than passing.

## Artifacts

| Path | Owner | Lifetime |
| --- | --- | --- |
| `.omo/drafts/<slug>.md` | ulw-plan scaffold | temporary |
| `.omo/drafts/<slug>.engineering.md` | this profile (`references/ledger-format.md`) | temporary, compaction-safe resume point |
| `.omo/specs/<slug>.md` | this profile (medium+ complexity) | temporary planning artifact; durable content moves to the repo via todos |
| `.omo/plans/<slug>.md` | ulw-plan scaffold + appended todos | consumed by `/ulw-execute` |
| `GLOSSARY.md`, `docs/adr/*` (or the repo's equivalents) | written by plan todos during execution | durable |

The plan uses ulw-plan's `PLAN_SECTION_HEADERS` unchanged. Engineering content lives in `## Scope > ### Engineering contract`, in nested todo lines, and in `## Success criteria > ### Traceability`.

## Plan gate

`plan-consultant` and `plan-reviewer` are spawnable when the user explicitly requested the ulw-plan workflow through either entry point (`PLAN_WORKFLOW_SKILLS = ["ulw-plan", "ulw-plan-engineering"]` in `senpi-task`), a `.omo/plans/*.md` file was touched this session, and `ulw-execute` was never invoked. The Senpi tracker records the user-request channel from the typed `/skill:ulw-plan-engineering` command, an expanded `<skill name="ulw-plan-engineering">` block, or the name in the user's own words after injected `<ultrawork-mode>` / `<system-reminder>` blocks are stripped, exactly as for `ulw-plan` (no additional masking). Extension-sourced input never arms it. The bootstrap path of `/ulw-execute` stays locked exactly as for `/ulw-plan`.

## ulw-execute propagation

When a todo carries `Engineering contract:` and `Worker skills (load_skills):` lines, ulw-execute copies the block into the worker brief, passes the skills as `load_skills`, and keys the completion contract on `Testing strategy:`: RED evidence before GREEN for `tdd` slices, the `Verification:` command's output meeting its observable for `non-unit` slices (`ulw-execute/SKILL.md`, "Engineering contract propagation"). Plans without those lines run unchanged.

## Evaluation scenarios

`scripts/eval-scenarios.json` (A simple validation bug, B sportsbook bet type, C messaging system replacement, D blue-green Helm releases, E cross-repo contract change) carries each scenario's prompt, classification, expected profile and the behavioural `must` / `must_not` properties; `references/eval-scenarios.md` explains how to run them.
