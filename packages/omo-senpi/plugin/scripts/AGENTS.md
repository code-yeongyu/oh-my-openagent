# plugin scripts

Build, stage and sync pipeline for the `@code-yeongyu/omo-senpi` Pi package. Hand-written Node ESM, except `install.mjs`, which `build-install.mjs` bundles from `src/install/cli-local.ts`. Paths without a directory are in `packages/omo-senpi/plugin/scripts/`; other paths are relative to `packages/omo-senpi/`.

## Where to look

| Script | Role |
|--------|------|
| `build-extension.mjs` | CLI and public exports of the bundle build. The logic is in the `build-extension-*.mjs` modules: `core` (what is built), `locations` (entry and output paths), `outputs` (output resolution), `settings` (externals and loader aliases), `asset-sources` (staged files), `entry` (one bundle), `sdk` (`plugin/runtime/omo-sdk/`). |
| `check-extension-current.mjs`, `check-generated-output-inventory.mjs` | `--check`: rebuild into a temporary root, compare every output byte for byte, and validate that canonical outputs are covered by the regenerable-artifact inventory. |
| `runtime-files.mjs` | One row per `plugin/runtime/omo-sdk/` file: entry, output, import name, byte ceiling and kept-module list. |
| `build-artifact.mjs` | Minification, build markers and portable paths. |
| `build-daemon-launch-spec.mjs` | Writes `plugin/daemon-launch-spec.json`. Its paths are relative; never interpolate the cwd, hostname or environment. |
| `build-stamp.mjs` | Writes the ignored `plugin/.build-stamp`, which the local launcher compares with HEAD to warn about a stale build (#13232). |
| `bundle-inputs.mjs`, `bundle-inputs-trace.mjs` | Trace inputs after a fresh build and write the manifest outside Git. |
| `build-install.mjs` | Bundles `src/install/cli-local.ts` into the ignored `plugin/scripts/install.mjs`; `--check` compares it with a scratch build. |
| `embed-directive.mjs` | Embeds the two ultrawork directives into `src/components/ultrawork/generated-directive.ts`. |
| `persona-artifacts.mjs` | Stages the memory personas. The names are literal here and `build-extension.test.mjs` locks them to the memory-core manifest. |
| `sync-skills.mjs` | Fills `plugin/skills/`; see [Skill sync](#skill-sync). |
| `stage-*.mjs` | Stage the LSP daemon, ast-grep, agent toolkit and `x-search` skill with freshness checks. `build:senpi-plugin` does not run `stage-agent-toolkit.mjs`. |
| `sync-version.mjs` | Copies the adapter version into `plugin/package.json`. |

## Adding a sidecar

A lazily loaded bundle must be declared in all of these places, or it is missing from the build, the installed package or the audits:

1. Entry and output paths in `build-extension-locations.mjs`, the output in `build-extension-outputs.mjs`, and the build call in `build-extension-core.mjs`.
2. Its import name in the externals of `build-extension-settings.mjs`.
3. `imports` in both `package.json` files: the adapter maps the name to source, the plugin maps it to the bundle.
4. `REQUIRED_PLUGIN_ARTIFACTS` in `src/install/plugin-artifacts.ts`, and `src/install/install-test-fixture.ts`.
5. `src/bundle-purity.test.ts`.
6. The table in `plugin/AGENTS.md`.

Then rebuild with `bun run build:senpi-plugin`, run the affected checks, and leave the generated outputs out of Git.

A new file under `plugin/runtime/omo-sdk/` needs one row in `runtime-files.mjs`, the matching `imports` entries and its `omo-sdk-<name>-static-modules.json` list. The build, freshness check, installer and ceilings read that table.

## Bundle inputs

- After a fresh build, run `bun run bundle-inputs --output <path>` to retain trace evidence. The default location is temporary; CI uploads the trace, not a Git blob. Use `bun run bundle-inputs:check --output <path>` to compare against saved evidence.
- Never add the trace to `build`, `prepare`, `build:senpi-plugin:stage` or a test chain. `bun install` runs `prepare`, and the trace there hung Windows installs. The script refuses to run in an install lifecycle and on Windows; regenerate the portable map on Linux or macOS (#11100).
- The trace sees file reads, directory listings, module loads and bundler inputs. It does not see existence probes or failed resolutions, so a new file that shadows a resolved path is not in the map.

## Skill sync

- `ulw-loop` and the skills registered in `native-skill-sources.mjs` ship as written, apart from blank-line normalization. A native name shadows the shared-pool skill of the same name, which other editions keep using unchanged.
- `sharedAssets` in that registry are copied byte for byte from `packages/shared-skills/skills/<name>/`. A missing asset, or a native file at the same path, fails the sync.
- Every other skill comes from the shared pool. The sync removes foreign harness sections, applies `senpi-skill-roster-overlay.mjs`, and adds a compatibility banner when the skill shows OpenCode-only calls (`senpi-compatibility-guidance.mjs`). `ulw-execute` also gets the `codex:` to `senpi:` overlay.

## Rules

- Never edit a generated output, and never bypass a missing, stale, undeclared or `--check` failure. Fix the source and rebuild.
- Never widen `SENPI_LOADER_ALIASES` (`build-extension-settings.mjs`) without the matching change in Senpi's `loader.ts` and in `src/bundle-purity.test.ts`.
- Never let foreign harness tokens (`multi_agent`, `spawn_agent`, `update_plan`, codex references) into synced skills or the embedded directives.
- Install paths write settings atomically with a backup, and never modify an artifact in place.
- Derive paths from `import.meta.url`, never from the cwd.
- Keep outputs deterministic: the same sources must give the same bytes on every host.
- `OMO_SENPI_PLUGIN_OUTPUT` redirects outputs for packaging builds. Handle it in any script that writes one.
- Tests sit beside the scripts. Some use `bun:test` and some `node:test`; check the import before adding a case.

## Commands

From the repository root:

```bash
node packages/omo-senpi/plugin/scripts/build-extension.mjs [--check]
node packages/omo-senpi/plugin/scripts/build-install.mjs [--check]
node packages/omo-senpi/plugin/scripts/sync-skills.mjs
node packages/omo-senpi/plugin/scripts/embed-directive.mjs [--check]
bun run build:senpi-plugin                      # build the plugin and its staged dependencies
bun test packages/omo-senpi/plugin/scripts/
```
