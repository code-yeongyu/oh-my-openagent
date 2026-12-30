# ulw-research - Research Orchestration and report-tools Runtime

`SKILL.md` is the research orchestration contract (team-first saturation, claim graph, convergence, delivery). `scripts/report-tools.mjs` is the zero-dependency Node CLI it calls in the deliverable phase: outcome manifest, gates, bounded repair, fact ledger, format extraction. The senpi sync overlays this runtime and most references onto Senpi's own `ulw-research` skill.

## Where to look

Every module in `scripts/` starts with a comment that states its job.

| Area | Files in `scripts/` |
|------|---------------------|
| CLI entry, dispatch, flags, exit codes | `report-tools.mjs`, `report-tools-commands.mjs`, `cli-support.mjs`, `entry-guard.mjs` |
| Frozen vocabulary: defect codes and their severity, enums, validators | `contracts.mjs` |
| Manifest and repair | `outcome.mjs`, `outcome-start.mjs`, `repair-tracker.mjs` |
| Static gates | `gates-static.mjs`, `gates-text.mjs`, `gates-figures.mjs`, `gates-structure.mjs`, `sources-citation.mjs` |
| Layout gates | `layout-probe.mjs`, `gates-layout.mjs` |
| Fidelity gate | `gates-fidelity.mjs`, `fidelity-*.mjs`, `claim-kinds.mjs` |
| Fact ledger, derived facts and units | `fact-*.mjs`, `unit*.mjs`, `rational.mjs` |
| Source snapshots and locators | `source-*.mjs`, `raw-*.mjs`, `html-text-map.mjs`, `conversion-probe.mjs` |
| Polish checks | `polish-*.mjs` |
| HTML, CSS and Markdown models | `html-*.mjs`, `css-*.mjs`, `md-lite.mjs`, `design-spec.mjs`, `format-extract*.mjs` |

In `references/`, `deliverable-phase.md` holds the phase contract and the flags of each command (section 10), and `report-gates.md` has one row per defect code. Two tables are generated from code: the per-kind table of `fact-ledger-grammar.md` from `KIND_RULES` (`fact-ledger-kinds.mjs --render-grammar`) and the table of `fidelity-claim-kinds.md` from `CLAIM_KINDS` (`claim-kinds.mjs --render-doc`).

## CLI contract

- `node "$SKILL_DIR/scripts/report-tools.mjs" --help --json` lists the commands.
- `outcome gate` records the gates in this order: `static`, `fidelity`, `layout`, `visual`, `proofread`. `fidelity` is `fact verify` on every reader-facing edition.
- Exit codes: `0` pass, `1` semantic failure (blockers, a failed verify, a blocked repair), `2` usage or IO. JSON goes to stdout and one summary line to stderr.

## Rules

- Zero runtime dependencies: plain ESM `.mjs`, `node:` builtins and sibling imports only, no `Bun.*`. It must run under Node >= 20 and Bun.
- Split modules by responsibility, never by size. Aim for 250 lines per `.mjs`; several older modules exceed it.
- The CLI never launches a browser. `layout-probe` prints one async expression; the orchestrator evaluates it through the browser skill's owned headless engine and passes the result back with `check --layout`.
- Decisions take time as an argument (`--now`, `startedAt`). Only command entry points default to the current clock.
- Severity lives only in `DEFECT_CODES`. Never add a severity override or a caller-supplied severity. The one sanctioned exception is `unsourced_number`, which follows the design spec's `Lineage:` mode.
- Never let a gate or the repair loop skip silently: a gate that cannot run is recorded `not_run`, and an integrity code blocks delivery.
- Never name a browser library in the references or `SKILL.md`; route through the browser skill.
- References and shipped scripts carry no Hangul (Korean match strings are `\u` escapes) and never three consecutive newlines, which the senpi sync would normalize and so break byte equality.
- Senpi's skill in `packages/omo-senpi/skills/ulw-research/` must not contain the assets it takes from here: `scripts/` and the references listed under `sharedAssets` in `packages/omo-senpi/plugin/scripts/native-skill-sources.mjs`. Both editions' sync suites assert the shipped copies equal these sources.
- Never hand-edit a shipped copy under `packages/omo-senpi/plugin/skills/` or the packaged plugin tree; edit here and re-sync.
- Never test prose. Pin machine-consumed values (CLI JSON, exit codes, extractor output, tracker decisions, defect-code vocabulary) and shipped-copy equality only.
- CLI tests spawn `node` with bun removed from `PATH`. Fixtures live only under `scripts/tests/fixtures/`, are depersonalized, and never ship.

## Commands

```bash
# from the repository root
bun test --timeout 20000 packages/shared-skills/skills/ulw-research/scripts
node packages/omo-senpi/plugin/scripts/sync-skills.mjs && bun test packages/omo-senpi/src/skills-sync.test.ts
```
