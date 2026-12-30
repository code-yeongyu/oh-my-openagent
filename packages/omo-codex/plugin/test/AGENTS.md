# plugin/test: aggregate plugin contract suite

`node:test` suites that check generated and installed artifacts: manifests, aggregate hook files, built CLIs and synced skills. They need `npm run build` first. `bun run test:codex` runs them after its build.

## Shared fixtures

| File | Role |
|------|------|
| `aggregate-plugin-fixture.mjs` | Manifest readers, hook collectors, structural `spawn_agent` scanning |
| `sync-skills-test-support.mjs` | Expected skill inventory and packaged-content assertions |
| `component-hook-contract-cases.mjs` | Per-component hook contract cases |
| `teammode-safety-fixture.mjs`, `node-dispatch-fixture.mjs` | Teammode and Windows dispatcher fixtures |

## Where to look

| Family | Suites |
|--------|--------|
| Hook wiring and Windows dispatch | `aggregate-hooks`, `bootstrap-hooks`, `hook-status-message`, `node-dispatch*` |
| Manifests, MCP, agents, models | `aggregate-*` |
| Migration | `migrate-codex-config`, `multi-agent-v2-regression`, `subagent-limit-migration` |
| Updates | `auto-update*` |
| Skill sync | `sync-skills*`, `ulw-plan-*`, `ulw-research-skill-contract`, `lcx-*` |
| Teammode | `teammode-*` |
| Built CLIs | `component-bundled-cli`, `component-bin-names` |

## Conventions

- Use `node:test`, `node:assert/strict` and `#given ... #when ... #then` names.
- Resolve paths from `import.meta.url`, isolate temporary roots per test, and spawn through `process.execPath`, never through an assumed shell.
- Assert idempotence with byte equality. A migration must not change user-owned settings, or any bytes on a repeat run.
- Parse balanced structures for structural checks; do not grep prose. Never assert prompt or skill wording: assert only machine-consumed fields and shipped-copy equality.
- Cover Windows behavior explicitly: `.cmd` shims, `commandWindows`, and PowerShell 5.1 limits.

## Test authoring gate

Before adding or changing a suite, answer all four. If an answer is missing, do not add it yet:

1. What observable contract over the generated or installed artifact does it protect?
2. What credible regression in the build, sync or install makes it fail?
3. Why does an existing suite not already catch it? Extend the family's suite or a shared fixture instead of adding a near-duplicate.
4. Does it need a seam no shipped artifact needs? If so, check the real artifact instead.

Reject copied inventories, exact string greps over sources, replays of a shared fixture through a wrapper, and assertions that restate a manifest field, unless the case guards a manifest, hook, migration, install or cross-platform contract that you name. A retained suite that fails on the base is a product bug to fix, never a suite to delete. The full list is in `.omo/rules/test-discipline.md`.

## Commands

- `npm test` from `plugin/`
- `node --test packages/omo-codex/plugin/test/<file>.test.mjs`; filter with `--test-name-pattern`
