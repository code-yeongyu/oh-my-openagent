# script/ - Build, Release and CI Automation

Bun/TypeScript automation, run mostly through root `package.json` scripts. Plural `scripts/` is a different directory for plain Node helpers. Most files carry a header comment with their usage; this guide lists the entry points and the rules that are easy to break.

## Build and generate

| Entry | Notes |
|-------|-------|
| `build.ts`, `build-cli-node.ts` | `bun run build`; the Node-runtime CLI bundle in `dist/cli-node` |
| `build-binaries.ts` | Writes the identical Node launcher into every `packages/oh-my-opencode-*` package |
| `build-omo-binary.ts` | Compiled omo release binaries with embedded sidecars. `release-desktop-engine-fixture.json` declares which targets ship `senpi-desktop-engine`; a missing promised engine fails the build. |
| `computer-engine-build.ts`, `computer-engine-release.ts` | Compile `omo-computer-engine` with its two macOS helpers, put the signed files where the darwin binaries embed them, and write `bin/computer-engine.json`, the checksums an npm install checks its download against. The engine starts the helpers from its own directory, so the three files always travel together. The release's Mac runs the first one without `node_modules`: no package imports in it. |
| `build-omob.ts` | `bun run omob`, the maintainer dev binary. It rebuilds the engines only when `crates/`, `Cargo.*` or `rust-toolchain.toml` change. |
| `build-omo-native.ts` | Stages the `omo-ai` payload |
| `build-codex-install.ts` | Bundles the Codex installer into `packages/omo-codex/scripts/install-dist/` with a source digest marker. Commit the output; `codex-install-bundle-freshness.test.ts` compares the git index copy with its sources. |
| `build-schema.ts`, `build-omo-schema.ts`, `build-help-schemas.ts` | See `assets/AGENTS.md`. Only the release runs `build-schema.ts assets` (#13256). |
| `build-model-capabilities.ts` | Refreshes `packages/omo-opencode/src/generated/model-capabilities.generated.json` from models.dev. It cannot be reproduced from the repository, so a shape test guards it, not a regenerate-and-compare (#16749). |
| `regenerate-generated.ts` | Runs every producer mapped in `ci-platform-bundles.mjs` and fails when a committed output differs. CI runs it on `dev` pushes and on PRs that are not web or docs only, so commit regenerated artifacts with their source. |
| `update-frontend-upstreams.mjs` | Bumps the shared-skills submodules and rewrites the ATTRIBUTION pins; `--check` verifies them |
| `install-codex-dev.ts` | `bun run install:codex-dev` replaces the Codex Light install in the real `~/.codex` with this checkout. It is for dogfooding, not QA; QA uses the isolated `CODEX_HOME` flow. |

## Release

| Entry | Notes |
|-------|-------|
| `pin-bump-senpi.mjs` | `bun run pin-bump:senpi`: the one transaction that moves the senpi pin, lockfile, runtime id and goldens. Never split those into separate PRs (REG-016). |
| `check-mcp-seed-catalogs.ts`, `refresh-mcp-seed-catalogs.ts` | The release drift check against the live `context7` and `grep_app` MCP servers (a confirmed 200 tool-list diff stops an ordinary release before its tag and only warns in the other runs; 429, timeouts, network errors, 5xx and an unconfirmed list warn) and the manual refresh of `packages/omo-senpi/src/components/builtin-mcps/seed-catalogs.generated.json`. |
| `emergency.ts` | The senpi, omo and desktop emergency chain; see `docs/reference/emergency-chain.md` |
| `release-latest-flag.ts` | Owns the GitHub Latest badge rule for every release path: `--latest` unless a published tag has a higher semver. The pipeline never passes `--prerelease`. |
| `verify-npm-payload.mjs`, `verify-omo-ai-payload.mjs`, `verify-openagent-wrapper.mjs` | Payload gates. The `omo-ai` gate caps the unpacked size at 30 MiB and requires a listed set of artifacts and at least 18 skills. |
| `sync-lazycodex-marketplace.ts`, `lazycodex-marketplace-validation.ts`, `lazycodex-runtime-dists.ts` | Copy the plugin into the `code-yeongyu/lazycodex` repository on every channel that publishes `lazycodex-ai`, stable or beta, then validate every runtime path |
| `changelog-fragments-cli.ts`, `check-pr-changelog.ts` | Fragment migration and the changelog gate; see `docs/reference/changelog-fragments.md` |
| `publish.ts`, `generate-changelog.ts`, `stats.ts` | Local multi-package publish alternative, release notes, download counts |

## CI selection

- `ci-fast-path.mjs` (`classifyCiMode`) decides which jobs run. A `dev` push runs the Linux root and Senpi tests when it touches a runtime path or its diff is unavailable (#17376). `ci-platform.yml`, `master` pushes and dispatches run every OS.
- `ci-platform-rules.mjs` selects macOS and Windows independently for a PR (#16456, #16737) and prints the deciding path in the job summary. It fails open: global inputs, the test preload's import closure and unmapped paths run both. `ci-platform-signals.mjs` holds the path and token lists. Windows is never narrowed.
- `ci-scope-canary.ts` comments on each merged PR whose CI skipped the OS that later failed on `dev`.
- `ci-leg-tests-guard.mjs` is the last step of every OS test leg. It fails a leg whose required tests were all skipped.
- `ci-whole-run-plan.ts` replays a commit's Linux legs as sandbox shards; run it from a trusted base checkout. A new Linux leg needs a row in `SHARDS` or a reason in `NOT_REPLAYED`. It refuses a change that selects macOS or Windows, whose legs must pass on that platform. For a merged PR, pass the merge commit's first parent as `--base-ref`.
- `ci-workflow-expressions.ts` evaluates workflow `if:` conditions with `@actions/expressions` and an allowlist. Never evaluate them as JavaScript.
- `auto-revert.ts` opens a revert PR for the merge that turned `dev` red and never reverts a revert.
- After any `ci.yml` edit, run `bun script/update-release-proof-contract.ts`. It rewrites `.github/scripts/release-proof-contract.json`; `allowedSkips` stay hand-written, and one that names a removed job or step fails the update.

## Tests

- `bun run test:fast` (`test-fast.ts`) runs the serial quarantine first, then `opencode-memory`, `root-rest` and `senpi` in parallel. A nested run refuses to start (`OMO_TEST_FAST_ACTIVE`), and `HEAVY_RUN_WORKERS` caps how many groups run at once.
- `root-test-serial-quarantine.ts` is the only list of tests that must run serially, each with its reason. `ci-root-test-partition.test.ts` pins it into the parallel bunfigs and the CI commands. Remove an entry only when its isolation problem is fixed, never to make a leg faster.
- CI runs each root test group as one `bun test` process without `--isolate`. Linux splits the remainder and `packages/omo-senpi` with `--shard`, balanced by `.github/ci-test-timings.json`. Never file-shard `packages/omo-opencode`: its global `zauc-*` mocks depend on load order.

Repository-wide audits that fail on changes made elsewhere:

| Test | Invariant |
|------|-----------|
| `package-registration-audit.test.ts` | Workspaces are classified, typechecked and in root devDependencies; no reverse edges between ROADMAP layers; `docs/reference/re-export-shim-inventory.md` is complete. Register a new core package in `core-package-paths.ts`. |
| `shared-core-extraction-guard.test.ts` | Core packages never import or depend on a harness adapter |
| `remote-import-guard*.test.ts` | Who may import the device service, relay and account layers |
| `home-directory-guard.test.ts`, `omo-home-guard.test.ts` | Production code resolves home paths through `userHomeDir()` and `omoHomeDir()` |
| `latest-model-ids-audit.test.ts` | The current model of a family is spelled only in `packages/model-core/src/latest-models.ts` |
| `tracked-evidence-paths-audit.test.ts` | No QA evidence is tracked |
| `agent-command-string-audit.test.ts` | Unsafe agent command strings need a categorized entry in `agent-command-string-audit.allowlist.json` |
| `agent-env.test.ts`, `agent-harness-wiring.test.ts` | The dev-environment scripts and harness wiring files agree |
| `test-environment-isolation.test.ts` | The test preload strips host credentials and restores the environment between files |

Other required checks: `bun run lint:ratchet`, `bun run check:tls-client`, `bun run knip:check`, and `bun run check:copy` (no em dashes in product copy).

## Subdirectories

- `agent/`: the dev-environment contract (`setup.sh`, `cleanup.sh`, `qa-sandbox.sh` and others). Follow the maintenance rule in the root `AGENTS.md` when you change it.
- `qa/`: QA drivers. `web-terminal-visual-qa.mjs` renders terminal evidence through a real xterm.js; never use `tmux capture-pane` for that. `omo-native-telemetry-qa.mjs [--evidence-dir <dir>] [--senpi-bin <path>]` is the end-to-end telemetry privacy check.
- `installer/`: mirrors release assets to R2. `sdk-parity/`: SDK, CLI and tool parity checks. `oxlint/`: lint plugin code. `fixtures/`: shared test fixtures.

`tsconfig.json` covers top-level `*.ts`, `installer/`, `qa/` and `sdk-parity/`; check it with `bun run typecheck:script`.
