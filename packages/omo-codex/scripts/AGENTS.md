# scripts: published installer entrypoint and its tests

- `install-local.mjs` is the published installer path and the documented isolated-QA entry. Never rename or move it. It is a thin shim that loads the generated bundle, building it first if it is missing.
- `install-dist/install-local.mjs` is generated from `../src/install/` and committed. Never edit it by hand; run `bun run build:codex-install` from the repository root.
- `install/*.d.mts` declares the types of the generated entry's exports.
- `check-model-catalog-parity.mjs` compares the three model catalog sources. Run it with Bun, not Node, because it imports TypeScript source.
- `codex-install-sandbox.ts` gives each test one root for every path the installer can resolve, and refuses paths outside it. Use it in new tests.

## Tests

The `*.test.mjs` files use `node:test` with real temporary directories and subprocesses, and run under plain Node. The root `bun test` excludes this directory, and `bun run test:codex` names each file, so add a new suite to that script in the root `package.json` or it never runs. The suites import from `install-dist/install-local.mjs`, so they test the committed bundle: rebuild it before trusting a result. `install-generated-bundle.test.mjs` and `install-local-entrypoint.test.mjs` pin its exports.

```bash
node --test packages/omo-codex/scripts/*.test.mjs
node --test packages/omo-codex/scripts/install-config.test.mjs
```
