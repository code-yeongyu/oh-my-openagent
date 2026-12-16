# script/ -- Build/Publish Automation

**Generated:** 2026-08-24

## OVERVIEW

Build, publish, QA, and repo-invariant automation. Run via `bun run <script>` from root package.json. Singular directory name (not "scripts/" -- the root `scripts/` dir holds node helpers like `check-third-party-notices.mjs`).

## SCRIPTS (top-level)

| File | Purpose |
|------|---------|
| `build-binaries.ts` | Writes 12 generated Node launcher packages for darwin/linux/windows (AVX2 + baseline) |
| `build-omo-binary.ts` + `release-desktop-engine-fixture.json` | Embed release sidecars, including `native/prebuilds/<host>/senpi-desktop-engine[.exe]` on declared-available targets; preserve executable mode, fail on a missing promised engine, and explicitly omit unsupported hosts |
| `build-omob.ts` + `omob-desktop-engine.ts` | Maintainer dev binary (`bun run omob`); before `build-omo-binary.ts` it builds the cache clone's `senpi-desktop-engine` with the release cargo flags, keyed on a `crates/` + `Cargo.*` + `rust-toolchain.toml` tree fingerprint stamped beside the binary, so an unchanged engine skips cargo |
| `build-cli-node.ts` | Node-runtime CLI bundle (`dist/cli-node`) for environments without Bun |
| `build.ts` | Main build entry (`bun run build`) |
| `build-codex-install.ts` | Bundle the Codex installer entrypoints into `packages/omo-codex/scripts/install-dist/`. Also embeds a source-freshness marker (`// omo-codex-install:<sourceDigest>:<bodyDigest>`) as line 2 of the generated bundle and exports `buildCodexInstaller()` / `digestCodexInstallerSources()` / `parseCodexInstallerArtifact()` for non-destructive freshness checks; guarded by `import.meta.main` |
| `build-omo-schema.ts` + `build-omo-schema-document.ts` | Generate the unified OMO config schema + companion document |
| `build-omo-native.ts` | Build the native omo runtime artifacts |
| `ensure-vendored-lsp-daemon.ts` | Build/watch the vendored LSP daemon (daemon bin + lock-dir watch) |
| `verify-omo-ai-payload.mjs` | omo-ai npm payload gate: required artifact list, 18-skill minimum, 31 MiB unpacked cap, no nested `node_modules`/source paths |
| `test-fast.ts` | `bun run test:fast` partitioned suite: `opencode-memory` -> `senpi` -> root-rest via `bunfig.win2.toml`. Groups run detached (own process groups) and are killed with the parent on SIGINT/SIGTERM; a spawned group inherits `OMO_TEST_FAST_ACTIVE=1` and re-entry refuses to recurse |
| `ci-fast-path.mjs` | CI skip classifier (`classifyCiMode`): a web-only diff or a generated release merge skips the heavy legs, while typecheck's root lint (copy, format, oxlint) and knip gates run on every event (#16318, `ci-web-only-gates.test.ts`); `macosMatrix` / `windowsMatrix` are true for every full-matrix push and dispatch; a pull request runs each OS's legs only when its change can behave differently there (`ci-platform-rules.mjs`, #16737), and both when its diff is unavailable. No label, body line or branch name changes it (#16077). `fullMatrix` is either of the two. Runtime-touching paths (`isRuntimePath`) are reported only |
| `ci-platform-rules.mjs` | Per-OS selection for pull requests (#16456, #16737) with the deciding path and rule per OS (`osReasons`, printed in ci-mode's summary). Fail open: global inputs (`package.json`, lockfiles, bunfig, tsconfig, Cargo, `.github/**`, `script/ci-*`, root `test-*.ts`, `test-support/`), the test preload's import closure, platform paths, orphan or unmapped generated files and any unmapped path run both. macOS is at least as wide as the former single full-matrix rule; Windows is never narrowed; the one narrowing is a changed platform branch naming only win32 (Windows only) |
| `ci-platform-signals.mjs` / `ci-platform-bundles.mjs` | The path categories and content tokens the rules read; the generated-bundle map (`BUNDLES`: bundle, producer, sources, every-PR freshness check), where a bundle selects no OS only when a mapped source changed with it |
| `ci-scope-canary.ts` | auto-revert.yml step on a red `CI platform` run: re-classifies every merge in auto-revert's red range and comments on each PR (and #16737) whose PR CI skipped the OS that failed. Shares auto-revert's real ports (`auto-revert-ports.ts`) |
| `ci-whole-run-plan.ts` | From a trusted base checkout, replay a commit's `ci.yml` Linux legs as sandbox shards (`--ref <sha>` prints arguments; `--runner <whole-run.ts>` runs them). Each Linux leg must appear in `SHARDS` or have a reason in `NOT_REPLAYED`. The `codex-full` shard runs `codex-compatibility (ubuntu-latest, full)` (#16760). Each step uses a separate `bash -eo pipefail`. `ci-workflow-expressions.ts` evaluates `if:` with `@actions/expressions` and an allowlist, never as JavaScript. `ci-whole-run-mode.ts` runs `classifyCiMode` over `--base-ref`...head (default `origin/<base>`; for a merged PR pass its merge commit's first parent). The planner refuses if either OS is selected (`fullMatrix`): the relevant Windows or macOS legs must pass on that platform. |
| `ci-leg-tests-guard.mjs` | Last step of every OS test leg (`judgeLeg`): fails a leg whose required tests were all skipped; passes an intended skip with a notice and job-summary line |
| `auto-revert.ts` / `auto-revert-culprit.ts` | `auto-revert.yml`'s driver: picks the merge that turned a red `dev` push run red (first red head after the last green head; the newest of several), opens `auto-revert/<sha>` with auto-merge and comments on the culprit PR; idempotent, never reverts a revert. Git and GitHub sit behind ports (`auto-revert.test.ts`) |
| `telemetry-schema-block.mjs` | Generate the telemetry schema doc block (`generateTelemetrySchemaBlock`) |
| `remove-stale-self-package-tests.ts` | Prune self-package tests that reference deleted sources |
| `agent-command-string-scan.ts` | Scan tracked sources for unsafe agent command strings; allowlisted exceptions live in `agent-command-string-audit.allowlist.json` |
| `verify-npm-payload.mjs` | npm payload verification |
| `build-help-schemas.ts` | Generate CLI help schemas |
| `build-schema.ts` + `build-schema-document.ts` | Zod schemas to both config JSON Schemas under `dist/`; `bun script/build-schema.ts assets` (the release stamp only, #13256) writes the committed `assets/omo.schema.json` and `assets/oh-my-opencode.schema.json` |
| `release-written-schemas.ts` | The changelog gate's rule that only the release-state PR (or a judged landing) may change those two files |
| `json-schema-defaulted-optional.ts` | Drops Zod-defaulted fields from generated `required` so both config schemas accept configs that omit them (#6445) |
| `build-model-capabilities.ts` | Refresh the model-capabilities data snapshot consumed by `packages/model-core/` from models.dev. Not reproducible from the repository, so its check is the shape test `packages/model-core/src/model-capabilities-snapshot-schema.test.ts`, not a regenerate-and-compare (#16749) |
| `patch-node-require-shim.ts` | Patches `dist/index.js` for Node/Electron require compatibility |
| `publish.ts` | Local multi-package publish alternative (platform packages + npm) |
| `generate-changelog.ts` | Release notes from git log, filters bot commits (imports `RELEASE_VERSION_PATTERN` from `release-latest-flag.ts`) |
| `update-release-proof-contract.ts` | Rewrites `.github/scripts/release-proof-contract.json` (job/step names + `workflowSha256`) from `ci.yml` with the proof helper's own functions; run it after any `ci.yml` change. Hand-written `allowedSkips` stay; one naming a removed job or step fails the update |
| `release-latest-flag.ts` | Owns the GitHub **Latest** badge rule for every release-creation path (`publish.yml` omo + LazyCodex steps, `publish.ts`): `resolveLatestFlag(version, publishedTags)` -> `--latest` unless an already published tag has a higher semver, then `--latest=false`. CLI reads tags on stdin: `gh release list --exclude-drafts --limit 1000 --json tagName --jq '.[].tagName' \| bun script/release-latest-flag.ts <version>`. The pipeline never passes `--prerelease` |
| `stats.ts` | npm + GitHub-release download counts (`gh api --paginate --slurp`; weekly `stats.yml`) |
| `sync-lazycodex-marketplace.ts` | Copy plugin + marketplace payload into the `code-yeongyu/lazycodex` repo (publish.yml stable releases) |
| `lazycodex-marketplace-validation.ts` | Validate the synced marketplace payload (runtime path args incl. Windows/absolute/`components/*/dist/*.js`) |
| `lazycodex-runtime-dists.ts` | Enumerate component runtime dists bundled into the published payload |
| `update-frontend-upstreams.mjs` | Bump shared-skills submodules + rewrite ATTRIBUTION pins (`--check` verifies) |
| `install-codex-dev.ts` | Dev dogfood installer: uninstall current Codex Light, then install this repo's local build into the REAL `~/.codex` stamped as version `dev` (`.../omo/dev/`, `(OmO dev)` hook prefix). Sets `LAZYCODEX_DEV_VERSION`. Run via `bun run install:codex-dev`. Flags: `--version=<x>`, `--no-uninstall`. NOT for QA — use the isolated `CODEX_HOME` flow for that. |

## SUBDIRS

- `qa/` -- QA drivers: `codex-marketplace-e2e.sh`, `web-terminal-visual-qa.mjs` (renders TUI evidence through real xterm.js + node-pty in a browser, true color; NEVER tmux capture-pane), `xterm-live-terminal.mjs` (live capture core), `strip-ansi.mjs`, `web-terminal-redaction.mjs`, `omo-native-telemetry-qa.mjs` (end-to-end telemetry privacy QA; `--evidence-dir <dir> --senpi-bin <path>`). Its adjacent `omo-native-telemetry-{provider,drive,capture,assertions,evidence}.mjs` modules own the scripted provider, isolated RPC lifecycle, capture server, privacy checks, and evidence output. Prompt progression waits for `agent_settled`; failure termination reserves a one-second grace inside the 120-second total drive budget, then escalates to SIGKILL without losing the original error. Evidence includes each session JSONL, redacted payloads, opt-out checks, and cleanup receipts.
- `fixtures/` -- shared script test fixtures (vendored LSP build owner).
- `agent/` -- dev-env contract: `setup.sh`, `cleanup.sh`, `cleanup-hook.sh`, `docker-dev.sh`, `qa-sandbox.sh`, `qa-docker.sh` (see root AGENTS.md DEVELOPMENT ENVIRONMENT).

## TESTS (61 `*.test.ts`)

Co-located per script (`build-binaries.test.ts`, `stats.test.ts`, `sync-lazycodex-marketplace.test.ts`, `package-layout.test.ts`, `lazycodex-marketplace-validation.pin.test.ts`, `web-terminal-visual-qa.test.ts`, ...). Repo-wide meta-audits also live here and run in root `bun test`:

| File | Invariant |
|------|-----------|
| `package-registration-audit.test.ts` | Workspaces registered, devDeps aligned, ROADMAP reverse-dependency edges stay zero, shim inventory complete |
| `shared-core-extraction-guard.test.ts` | `packages/*-core` stay harness-neutral (no harness-adapter imports/deps) |
| `agent-env.test.ts` / `agent-harness-wiring.test.ts` / `agents-md-dev-env.test.ts` | Dev-env scripts and harness wiring files stay in sync; CLAUDE.md exists beside AGENTS.md |
| `codex-install-bundle-freshness.test.ts` | The COMMITTED Codex installer bundle matches its sources: reads the bundle from the git index (`git show :packages/omo-codex/scripts/install-dist/install-local.mjs`), checks the build marker is present and self-consistent, and asserts the current source digest matches it |
| `agent-command-string-audit.test.ts` (+ `agent-command-string-scan.test.ts`) | Bare/unsafe agent command strings in tracked sources must be allowlisted (`agent-command-string-audit.allowlist.json`, categorized) |
| `ci-root-test-partition.test.ts` / `root-test-config.test.ts` | `ci.yml` root test job and the `bunfig.*.toml` partition stay in sync |
| `root-test-serial-quarantine.ts` | Single source of truth for the test files every parallel CI leg runs serially first, with the documented reason per entry; pinned into both parallel bunfigs and both leg commands by `ci-root-test-partition.test.ts` |
| `test-environment-isolation.test.ts` | The test preload strips `OPENCODE_SERVER_PASSWORD` so credentials never reach tests |

## TSCONFIG

`tsconfig.json` is script-specific (separate from package `src/`). It includes all top-level `script/*.ts` files so build and release automation stay in the Bun-typed TypeScript project instead of falling back to inferred LSP projects. Typechecked via `bun run typecheck:script`.

## NOTE

CI runs each root test group as one serial `bun test` process with no isolation runner. On Linux the remainder and `packages/omo-senpi` are split across jobs with `bun test --shard` balanced by `.github/ci-test-timings.json`; omo-opencode is never file-sharded (global zauc mocks).
