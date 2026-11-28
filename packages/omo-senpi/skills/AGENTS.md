# skills

Native Senpi skills authored directly against the Senpi tool surface (not ported from Codex or the shared pool). `plugin/scripts/sync-skills.mjs` ships the native registry verbatim; shared-pool skills (ulw-execute, git, ...) get senpi overlays at sync time. Earned by score: 12 skill dirs with their own authoring contract.

## WHERE TO LOOK

| Skill | Role |
|-------|------|
| `mass-ulw/` | Dag orchestration at repo scale (a graph sized to the request, one run per phase, file handoff between nodes, size formula, node categories). `references/planning.md` is read before the first dag: sizing, node prompt contract, verification, failure playbook. `references/library.md` covers saved graphs: store a definition once and re-run it by name through `plugin/runtime/dag/library.js`. |
| `ultrawork/` | Senpi-native ultrawork directive sources, embedded into `src/components/ultrawork/generated-directive.ts` by `plugin/scripts/embed-directive.mjs` (build fails on non-senpi harness tokens). `SKILL.md` is the default directive, and its body is what `/skill:ultrawork` expands; `references/gpt.md` is the directive GPT models receive. Each is a complete prompt of its own: a change to one never reaches the other, and neither file carries markers or fragments of the other (#14441). The ultrawork component selects by receiving model (`src/components/ultrawork/directive-variants.ts`). |
| `ulw-plan/` | Read-only planning lifecycle: draft -> plan with explicit approval; `scripts/scaffold-plan.mjs` scaffolds guarded `.omo` artifacts. |
| `ulw-loop/` | Goal/QA lifecycle loop; component-owned native source, shipped verbatim. |
| `ulw-research/` | Claim-graph research orchestration: claims enter `claim-graph.md` as `verified-claims`; unsupported claims stay unresolved/refuted. |
| `hyperplan/` | Adversarial cross-critique planning; debate rounds and planner handoff must not be skipped. |
| `init-deep/` | Hierarchical AGENTS.md generation via a size-formula dag map-reduce (quick scanners -> high writers, ALWAYS-REDUCE); senpi-local override shadowing the shared-pool copy. |
| `onboarding/` | First-run onboarding; `qa-validator.sh` pins the skill contract (front matter `name: onboarding`), `qa-savings-fixture.sh` expects `qa-savings-fixture: OK`. |
| `visualize/` | Builds a self-contained HTML page to show inline in a thread (`show_html_page`, previewed with the OmO desktop's `desktop_html_preview`): a short router to `data-scientist` (figures, traceable query) and `frontend` (design), plus the inline-page constraints (no network, host theme tokens, scripts-off render, render-and-look in both themes at 390 px and the reply width). |
| `omo/` | omo's own configuration from a js eval cell through the shipped omo SDK (`OMO_SDK_ROOT`): status, explain, the policy check, model swaps, edit with a receipt, revert. Typed helpers in `scripts/sdk/` (strict TypeScript, a port over the config API held to the SDK type by `src/components/omo-sdk/skill-port.conformance.test.ts`; `reviewedEdit` checks, then edits); `references/` teach only the SDK's allowlist (routing keys of builtin categories and agents, typed `engine:` compaction and retry settings), never a file path or a file tool. |
| `omo-relay/` | Work on the account's other devices from a js eval cell: typed helpers in `scripts/sdk/` (strict TypeScript, ports over the shipped fleet client and the thread tools) run one operation on every machine, chosen machines or several threads and answer one outcome per target; `references/` hold the observed machine calls, the parallel shapes and the error codes. |
| `give-me-tips/` | Explains any senpi tip in depth (`Tip:` lines incl. the Fable-5-refusal fallback tip and the kibitzer `Aha moment!` recall notice); queries the product's tip list first (`omo --list-tips` on OmO Native, `senpi --list-tips` on a plain senpi install), checks what THIS user can see, verifies feature code before explaining. |

## CONVENTIONS

- Every skill is a directory with a mandatory `SKILL.md` (YAML front matter, `name:` pinned by the onboarding validator). Supporting material splits into `references/` (loaded selectively by the parent skill) and `scripts/`.
- Orchestration contracts are prose plus exact templates: standalone node prompts with TASK/SCOPE/VERIFY/STOP WHEN, `category` routing, disjoint write scopes, bounded fan-in, a real check on the deliverable (a verification node only when the check needs one). `dependsOn` is ordering only; data flows through files or eval-generated prompts.
- Markdown headings, serialized field names, and documented paths are contracts: `PLAN_SECTION_HEADERS`, `.omo/drafts/<slug>.md`, `.omo/plans/<slug>.md`, `claim-graph.md`, `verified-claims`, `team_run_id`.
- `scaffold-plan.mjs` targets Node and Bun, `node:*` built-ins only, deterministic output, refuses unsafe paths, symlinks, non-`.md` targets, and invalid slugs; preserves edited artifacts unless `--reset [--force]`.

## ANTI-PATTERNS

- init-deep: the main session NEVER reads raw chunk reports or node outputs (ALWAYS-REDUCE); scanners never write AGENTS.md; existing files are read before overwrite; generated managed blocks are never hand-edited.
- mass-ulw: no dag before reading `references/planning.md`; no dependency edge for a fact the orchestrator already knows (paste it into the prompt); no done report before the deliverable passes a real check; no fan-out wider than the request asks for.
- ulw-plan: no self-activation; no implementer dispatch (read-only lane); waits for explicit approval; never begins execution.
- ulw-loop: no sleep/timed polling for async state. ultrawork: no `tmux capture-pane` as visual evidence; paired cleanup required.
- Workers never edit outside the assigned scope and never commit.

## COMMANDS

```bash
bash skills/onboarding/qa-validator.sh
bash skills/onboarding/qa-savings-fixture.sh
node skills/ulw-plan/scripts/scaffold-plan.mjs <slug> [--clear|--unclear] [--draft-only] [--review-required] [--reset [--force]]
```
