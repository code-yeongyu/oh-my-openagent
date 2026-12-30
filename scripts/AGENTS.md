# scripts/ - Root Node Helpers

Small Node ESM helpers, kept apart from the Bun/TypeScript automation in singular `script/`.

## WHERE TO LOOK

| File | Purpose |
|------|---------|
| `check-third-party-notices.mjs` | Validate third-party notice coverage for source and shipped payloads; `parseNpmPackJson` normalizes npm 11 (array) and npm 12 (keyed object) `npm pack --dry-run --json` manifests |
| `third-party-notice-requirements.mjs` | Declarative notice requirements and path/package matching |
| `desktop-package-boundaries.test.mjs` | The allowed import edges between the `senpi-desktop-*` packages; run by `bun run test:desktop` |
| `ci/review-evidence.mjs` | Compare watched sources or run all registered TLA-ts models. A missing base or no match selects all; zero executed checks fail. |
| `ci/check-tla-deadlock.mjs` | Verify the opt-in deadlock flag with a real checker and a terminal fixture. |
| `ci/check-tla-mutations.mjs` | Check the clean graphs and reproduce named counterexamples in memory, in up to four worker threads (`ci/tla-mutation-worker.mjs`), with some models' rows in `ci/<name>-mutations.mjs`. The `tla-mutations` job of `review-evidence.yml` runs it. Setup and bounds: `specs/tla/MUTATIONS.md`. |

## COMMANDS

```bash
node --test scripts/check-third-party-notices.test.mjs scripts/ci/review-evidence.test.mjs
node scripts/check-third-party-notices.mjs
node scripts/check-third-party-notices.mjs --ship
```

`bun run test:codex` invokes the `--ship` check after building the Codex payload. Release workflows also rely on this surface before publication.

After setting `TLA_PACKAGE_PATH` as in `specs/tla/MUTATIONS.md`, run `node --test scripts/ci/check-tla-deadlock.mjs` and `node scripts/ci/check-tla-mutations.mjs`.

`check-third-party-notices.test.mjs` covers only spawn resolution and `parseNpmPackJson`, not notice discovery or its failure cases, so run the checker itself after changing either.

## CONVENTIONS

- Keep these files plain Node ESM; they run in packaging and compatibility flows that should not depend on Bun APIs.
- Put general build, release, QA, and repository-invariant automation in `script/`, not here.
- Add notice requirements declaratively in `third-party-notice-requirements.mjs`; keep traversal and reporting in the checker.
- Error output must identify the missing requirement or unexpected shipped path without exposing credentials or environment dumps.

## ANTI-PATTERNS

- Do not move these helpers into `script/` without updating package scripts, CI, and published-path assumptions.
- Do not skip the `--ship` mode when changing the Codex or npm payload.
- Do not duplicate third-party package rules inside tests; test the exported requirement table.
- Never change a TLA property to make a mutation fail; each row must reproduce its named counterexample against the unchanged property.
