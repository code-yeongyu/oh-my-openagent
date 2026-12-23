# skills

Native Senpi skills, written directly against the Senpi tool surface. `plugin/scripts/sync-skills.mjs` ships them as written; shared-pool skills live in `packages/shared-skills/` and get Senpi overlays at sync time. A new skill must be registered in `plugin/scripts/native-skill-sources.mjs`, unless its component contributes it. The credential-gated `x-search` skill is not here; its source is `src/components/x-search/skill/SKILL.md`.

## Skills

| Skill | Role |
|-------|------|
| `computer-use/` | The `computer` eval global. Generated from `packages/omo-computer-prelude/skill/SKILL.md` by that package's `generate:skill`; do not edit it here. Not in `native-skill-sources.mjs`: every session would load it. The build copies it to `extensions/computer-use/`, and the computer-use component contributes it with the eval binding only. |
| `give-me-tips/` | Explains a Senpi or OmO tip after checking it against the product's own tip list. |
| `hyperplan/` | Adversarial cross-critique planning. |
| `init-deep/` | Generates the AGENTS.md hierarchy with a workflow of `quick` scanners and `unspecified-high` writers. Overrides the shared-pool skill. |
| `mass-ulw/` | Workflow orchestration. `references/planning.md` covers sizing and node prompts, `references/library.md` saved graphs. |
| `omo-relay/` | Work on the account's other devices. `scripts/sdk/` is strict TypeScript with its own `tsconfig.json`. |
| `onboarding/` | First-run onboarding. |
| `ultrawork/` | The two ultrawork directives. |
| `ulw-loop/` | Goal and QA loop. |
| `ulw-plan/` | Read-only planning with explicit approval. Overrides the shared-pool skill. |
| `ulw-research/` | Claim-graph research. Its shared assets are copied in from `packages/shared-skills/` at sync time; do not add native copies. |
| `visualize/` | Self-contained HTML pages shown in a thread. |

## Contracts

- Every skill is a directory with a `SKILL.md` that has YAML front matter. Put material that is not always needed in `references/` and tell the reader when to load it.
- `ultrawork/SKILL.md` is the default directive and what `/skill:ultrawork` expands to; `ultrawork/references/gpt.md` is the directive for GPT models. Each is a complete prompt. Do not share fragments or markers between them (#14441). After a change, run `embed-directive.mjs`; it fails on tokens of other harnesses.
- Headings, field names and paths that scripts or components parse are contracts: `PLAN_SECTION_HEADERS`, `.omo/drafts/<slug>.md`, `.omo/plans/<slug>.md`, `claim-graph.md`, `verified-claims`, `team_run_id`.
- A question that gates an action uses a header from `PINNED_GATE_HEADERS` (`src/components/question-gates/gate-rule.ts`), so the host refuses to act without an answer.
- Name an eval-only tool in its eval form, `tool.<name>(...)`, and name only slash commands that exist. Tests check both.
- `ulw-plan/scripts/scaffold-plan.mjs` uses only `node:*` builtins and runs on Node and Bun. It writes only `.md` files under `.omo/`, refuses symlinks and unsafe slugs, and keeps edited files unless both `--reset` and `--force` are given.

## Behavior to preserve

- `init-deep`: the main session never reads raw chunk reports or node outputs. Scanners never write AGENTS.md, and existing files are read before they are overwritten. The managed block it writes to the git exclude file is never edited by hand.
- `mass-ulw`: no graph before `references/planning.md` is read, no dependency edge for a fact the orchestrator already knows, no fan-out wider than the request, and no done report before the deliverable passes a real check. `dependsOn` is ordering only; data moves through files or prompts.
- `ulw-plan`: never activates itself, never dispatches implementers, waits for explicit approval and never starts execution.
- `hyperplan`: the debate rounds and the planner handoff must not be skipped.
- `ulw-research`: unsupported claims stay unresolved or refuted.
- `ulw-loop`: no sleep or timed polling for asynchronous state.
- `ultrawork`: `tmux capture-pane` is never visual evidence, and every resource a run creates is cleaned up.
- Workers never edit outside their assigned scope and never commit.

## Commands

From the repository root; the onboarding checks read repository-relative paths:

```bash
bash packages/omo-senpi/skills/onboarding/qa-validator.sh
bash packages/omo-senpi/skills/onboarding/qa-savings-fixture.sh
node packages/omo-senpi/plugin/scripts/embed-directive.mjs --check
bun check --no-script --all -p packages/omo-senpi/skills/omo-relay/scripts/sdk/tsconfig.json
```
