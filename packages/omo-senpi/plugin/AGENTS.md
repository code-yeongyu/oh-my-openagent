# omo-senpi plugin

The Pi package `@code-yeongyu/omo-senpi`. Only local-path installs are supported (`senpi install <absolute path to this directory>`); `git:` and `npm:` installs are not, because skills and parts of the runtime are generated and not tracked. Paths below are relative to `packages/omo-senpi/`.

## Layout

The built `extensions/` tree, generated runtime sidecars, installer and daemon
launch spec are reproduced locally by `bun run build:senpi-plugin`. Do not stage
them with source changes. The handwritten `runtime/dag/` remains tracked.

| Path | Purpose |
|------|---------|
| `plugin/package.json` | Pi manifest. `pi.extensions` loads `extensions/omo.js`; `imports` maps every lazy sidecar to its bundle. |
| `plugin/extensions/` | Generated, ignored minified bundles, plus the persona texts, wasm files and worker entries they load from beside themselves. |
| `plugin/runtime/` | `dag/` is hand-written. `omo-sdk/`, `thread-sdk/`, `agent-toolkit-sdk/`, `bunshin-ts/` and `rollback-migrate.js` are generated and ignored. `lsp-daemon/`, `ast-grep-mcp/` and `agent-toolkit/` are staged and not tracked. |
| `plugin/skills/` | Generated and ignored. The source pools are described in `plugin/scripts/AGENTS.md`. |
| `plugin/skills-conditional/` | Generated and ignored. Holds the `x-search` skill. |
| `plugin/daemon-launch-spec.json` | Generated and ignored: the one launch profile for every daemon host. |
| `plugin/scripts/` | Hand-written build, stage and sync scripts, plus the generated and ignored local installer (`install.mjs`). Own AGENTS.md. |

## Manifest rules

- Do not add `pi.skills`. The launcher loads this package with `--extension`, and Senpi applies no user filter to such a manifest, so an entry would defeat `disabled_skills`. `src/components/bundled-skills` contributes the skills at runtime instead.
- `x-search` stays outside `plugin/skills/`: its component contributes the skill only when an xAI credential exists. Keep `skills-conditional` in `files`, in the payload lists of `script/build-omo-native.ts` and `script/build-omo-binary.ts`, and in the installer's required artifacts, or the shipped package loses the skill without an error.
- A manifest change must keep `src/package-shape.test.ts` and `src/plugin-manifest.test.ts` green.

## Generated files

- Build inputs are versioned; the plugin artifacts are not. Build from the root with `bun run build:senpi-plugin` before installing or checking a source checkout. The packaged plugin includes the built outputs.
- Never hand-edit `plugin/extensions/`, `plugin/skills/`, `plugin/skills-conditional/` or a generated or staged directory under `plugin/runtime/`. Change the source and rebuild.
- Treat the bundles as opaque, and ignore LSP diagnostics on them. A `// omo:<fingerprint>` marker ties each bundle to its sources.
- For a stale or wrong bundle, run `node packages/omo-senpi/plugin/scripts/build-extension.mjs --check` and fix the source.

## Lazy sidecars

`omo.js` is loaded on every start and has a byte budget, so an implementation that only some sessions use ships as its own bundle. The entry keeps the synchronous registration (names, descriptions, hooks) and imports the rest on first use. One import is shared per process. A failed load is not cached: it is reported with the reinstall step and the next use retries.

| Import | Source under `src/` | Bundle in `extensions/` | Loaded |
|--------|---------------------|-------------------------|--------|
| `#omo-task-runtime` | `extension/omo-task.ts` | `omo-task.js` | When the `task` component registers. |
| `#omo-thread-client-runtime`, `#omo-thread-session-runtime` | `components/thread/client-runtime.ts` | `omo-thread-client.js` | First asynchronous thread or gateway operation. |
| `#omo-wake-runtime` | `components/thread/wake/wake-runtime.ts` | `omo-wake.js` | First wake of a parked session. |
| `#omo-memory-commands-runtime`, `#memory-completion-links` | `components/memory/commands/runtime.ts` | `omo-memory-commands.js` | First memory slash command; also dream selection, a facts apply, stale-lock repair, a due maintenance pass, and dream or reflection finalization. |
| `#omo-memory-doctor-runtime` | `components/memory/commands/doctor-runtime.ts` | `omo-memory-doctor.js` | First `/doctor`. |
| `#omo-memory-memfs-runtime` | `components/memory/commands/memfs-runtime.ts` | `omo-memory-memfs.js` | First `/memfs`. |
| `#omo-memory-palace-runtime` | `components/memory/palace/runtime.ts` | `omo-memory-palace.js` | First `/palace` or `/people`. |
| `#omo-recall-store-runtime`, `#memory-external-projection` | `components/memory/recall-store-runtime.ts` | `omo-recall-store.js` | First recall corpus load, or a compile of a repository with non-system files. On failure recall tokenizes instead. |
| `#omo-memory-sync-runtime` | `components/memory/sync-runtime.ts` | `omo-memory-sync.js` | Memory sync. Loads `loro_wasm_bg.wasm` and `CaseFolding.txt` from beside itself. |
| `#omo-memory-sync-rpc-runtime` | `components/memory/sync-rpc-runtime.ts` | `omo-memory-sync-rpc.js` | First `omo.memory.sync.*` call. |
| `#omo-device-account-runtime` | `components/memory/device-session/account-runtime.ts` | `omo-device-account.js` | First memory sync resolve, or a desktop launch's memory-sync claim. |
| `#omo-device-service-runtime` | `components/device-service/runtime.ts` | `omo-device-service.js` | After first paint; at extension load in the operator daemon. |
| `#omo-session-history-runtime` | `components/onboarding/session-history/runtime.ts` | `omo-session-history.js` | First onboarding project or session listing. |
| `#omo-computer-use-runtime` | `components/computer-use/runtime.ts` | `omo-computer-use.js` | First `/computer`, activation or tool call. |
| `#omo-desktop-toolkit-runtime` | `components/desktop-toolkit/runtime.ts` | `omo-desktop-toolkit.js` | A session offered `omo_toolkits`. |
| `#omo-claim-receipt-runtime` | `components/claim-receipt/runtime.ts` | `omo-claim-receipt.js` | First finished answer, or a shell call naming `gh`. |
| `#omo-claude-code-runtime` | `components/claude-code/acquire.ts` | `omo-claude-code.js` | First turn or sign-in that needs a missing Claude Code executable. |
| `#omo-feedback-runtime` | `components/feedback/runtime.ts` | `omo-feedback.js` | First report. |
| `#omo-telemetry-posthog-runtime` | `components/telemetry/posthog-runtime.ts` | `omo-telemetry-posthog.js` | First capture. |
| `#omo-telemetry-otlp-runtime` | `components/telemetry/otlp-runtime.ts` | `omo-telemetry-otlp.js` | First OTLP export. |
| `#omo-telemetry-recovery-runtime`, `#telemetry-immediate-send` | `components/telemetry/session-summary-recovery.ts` | `omo-telemetry-recovery.js` | A summary window closing, a sweep or opt-out purge with work to do, or an immediate send. |
| by URL | `components/init-deep-advisor/runtime.ts` | `omo-init-deep-advisor.js` | An eligible first prompt. |
| by URL | `components/onboarding/scan-runtime.ts` | `omo-onboarding-scan.js` | First onboarding claim, scan or state call. |
| by URL | `components/side-panel/runtime.ts` | `omo-side-panel.js` | First session with the panel on. |

- `#memory-completion-links`, `#memory-external-projection` and `#telemetry-immediate-send` are imported by core packages, which map the same names to their own source for every other consumer.
- `omo-thread-client.js` inlines TypeBox instead of using Senpi's loader alias, because the `omo` CLI imports it outside any engine (#14204).
- `omo-member.js`, `memory-run-supervisor.mjs`, `gateway-store-worker.mjs` and `omo-computer-run-worker.mjs` are separate process or worker entries, not sidecars. The last two exist because a bundler cannot inline a worker entry.

`plugin/scripts/AGENTS.md` lists every place a new sidecar must be declared.

## DAG runtime

`plugin/runtime/dag/sdk.js` is the workflow SDK for eval cells, and `library.js` loads saved definitions by name for the `mass-ulw` skill. RPC payloads are snake_case (`run_id`) while the JavaScript API is camelCase (`runId`). Keep that boundary.
