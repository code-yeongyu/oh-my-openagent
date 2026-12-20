# packages/omo-native

**Role:** Adapter - distribution package for the senpi-based omo native edition.

Publishes npm package `omo-ai` (bin `omo`) on the channel its version names: a prerelease on `beta`, a stable release on `latest`. The launcher in `bin/` runs the
exact-pinned `@code-yeongyu/senpi` CLI with `--extension <pkgRoot>/plugin`, where `plugin/` is the staged
omo-senpi plugin payload produced by `bun run build:omo-native` (gitignored, never committed).

- `bin/omo.js` - launcher entry (dispatch, doctor, setup, senpi passthrough)
- brand: the launcher injects a `SENPI_BRAND` profile (name, `~/.omo/agent` home, `OMO_*` env prefix, wire identity, omo-ai update channel of the running version) so the pinned engine presents as omo; `--version` and every self-update spelling are answered by the launcher. See `docs/reference/omo-ai-publishing.md`.
- `bin/lib/` - launcher modules:
  - `launcher.js` — `runLauncher()` dispatch, senpi environment/brand/update routing
  - `agent-dir.js` — `canonicalAgentDir()`, `adoptLegacyFlatState()`, legacy flat-dir migration
  - `legacy-service-credentials.js` — run after `--omo-home` selection, before help or runtime handoff. Only a successful removal on an interactive launch can suggest `omo login`, on stderr. Commands and redirected sessions clean up silently. The compiled `__kill-guard` path never migrates state. Never use a local file to identify a device for remote revocation.
  - `setup-detect.js` / `setup-import.js` / `setup-models.js` / `setup-report.js` — harness detection, SQLite read-only import, provider mapping, report rendering
  - `setup-detect-cache.js` / `setup-detect-refresh.js` — the interactive launch's setup-suggestion cache: a
    synchronous, fail-open read of `harness-detect-cache.json` in the canonical agent dir, fingerprinted over
    every detection input (`detectedFilePaths`, mtime+size) with a TTL; a stale or missing cache never blocks
    the engine spawn - it is rebuilt by a detached, unref'd refresh child (`setup-detect-refresh.js`, the only
    writer) while the launch answers from the cached or empty value. `omo setup` and `omo doctor` always run
    full live detection and never read the cache.
  - `bun-runtime.js` / `child-process.js` — `maybeReexecUnderBun`, `findBunBinary`, `probeBunVersion`,
    `spawnNode`/`runChild`. Runtime policy: a machine with bun runs omo on bun, no config needed, and
    every bun is held to `BUN_MIN_VERSION` (1.4.0; node:sqlite + worker_threads). A bun the user chose
    (a bun-global install or `OMO_RUNTIME=bun`) that is older fails at startup with `OmO needs Bun >= 1.4.0
    (found X); run \`bun upgrade\`` instead of silently switching runtimes; any other install (npm,
    project-local, bunx) probes the discovered bun and stays on node when it is older. A process already
    running on an older bun nobody chose (`resolveBunGuard`) hands off to a real node pinned with
    `OMO_RUNTIME=node`, or fails with the same message when there is none (#9563). `OMO_RUNTIME=node`
    always stays on node.
    POSIX handoffs use `execve` with argv[0], preserving the PID, args and environment without a
    resident wrapper. Windows, missing execve and thrown execve retain async `runChild`. The fallback forwards `SIGTERM`/`SIGHUP`, waits up to
    `OMO_SIGNAL_GRACE_MS` (default 10s), then re-raises an ignored signal. It waits for `SIGINT`
    without forwarding it twice. Never use `spawnSync` for these long-lived handoffs.
  - `bun-bin-shim.js` — `ensureBunBinShim`: prepares a shell/JS prelude in the package-owned
    entrypoint so `omo` starts without node on PATH (every installed POSIX copy): `bin/omo.js` ships
    `#!/usr/bin/env node` plus a sh launcher line 2 (bun, then node, else one line and exit 127), and
    preparation swaps ONLY line 1 for `#!/bin/sh`: idempotent, same-directory temp + rename keeping the
    mode, only this user's regular file at `<pkg>/bin/omo.js` (realpath, no symlink out), one stderr
    line on failure, never blocking (`bun-bin-shim-entry-rewrite.test.ts`). Keep line 2 unformatted
    (`.prettierignore`). Launch
    and trusted postinstall prepare it (#9293, #15865); bun and npm block that postinstall by
    default, so `omo update` runs `bun add -g --trust`. Both global bin paths
    remain Bun-owned symlinks; only marked legacy wrappers for this install are restored to links
    (#11019). Windows keeps the shipped Node shebang: its npm and bun shims are generated from it,
    so the shipped file and the package.json bin stay `#!/usr/bin/env node`. A first manual upgrade from an older
    shim can fail before the new code runs; one new-version launch migrates it for the next update.
  - `diagnostics.js` — the SDK `diagnostics` namespace's one body (`run`, `models`,
    `fixReflectionLock`, `reapStaleEngines`), `// @ts-check` against `diagnostics-contract.d.ts`;
    each call takes its ports as one argument with real defaults and answers findings as data
    (`diagnostics-findings.js` holds the shape and the `<PREFIX> <message>` rendering). `run`
    composes the npm launcher's and the compiled binary's section lists (`diagnostics-run.js`).
  - `doctor.js` — `omo doctor` as the adapter over that core for both binaries: parse argv, one
    call, render. `engine-processes.js` splits live engines into stale (interactive, PPID 1),
    attached and managed (`--mode`); `reapStaleEngines` terminates ONLY explicitly named pids that
    are still stale at request time. Pattern-killing is forbidden.
  - `engine-prepare.js` - the installed-engine preparation (compile-safe css-tree data; the Claude Code UA floor rewrite went away with senpi#5131, and the RPC stream guard is senpi's own `createRpcStdoutSink` since senpi#7658). postinstall (`bin/senpi-patch.mjs`) runs it and stamps the engine tree with `.omo-engine-prepared` (the omo-ai package version); the launcher runs `ensureEnginePrepared` before every engine start so an install whose scripts never ran (`ignore-scripts=true`, Bun's blocked postinstalls) is prepared on first launch (#8713). A failure warns with the reinstall command and never blocks the launch.
  - `launch-spec-mode.js` - `normalizeLaunchSpecMode` strips group/world write bits from `plugin/daemon-launch-spec.json` (regular file owned by this user only, `lstat`, never through a symlink; no-op on win32) because npm/bun extraction applies the installer's umask and the task host refuses a writable spec (#9208). `engine-prepare.js` `preparePluginLaunchSpec` runs it fail-open on every launch (`preparedSenpi()`, before `omo doctor`) and in postinstall; `launchSpecFindings` gives `omo doctor` (npm and compiled) a fail finding with the fix when the host would still refuse the spec.
  - `category-coverage.js` - the task-category coverage lines of doctor and the setup summary: the pinned engine's
    offline ModelRuntime (read-only auth.json, models.json, env keys; nothing written) classified by the senpi-task
    resolver through `plugin/runtime/category-coverage/index.js`, which `build:omo-native` bundles from
    `category-coverage-entry.ts`. Fail-open: any error prints no line and omits the row.
  - `config-doctor.js` - doctor's `WARN config: <file>: <key> ignored (...)` lines, one per key the omo.json loader dropped, one per file it did not load, and one per unresolvable `agents.<name>.prompt_append` value (`<file>: agents.<name>.prompt_append could not be resolved (<reason>): <value>`), from `configDoctorFindings` (`config-doctor-runtime.ts`, each finding keeping its loader diagnostic as details) through the same staged runtime bundle; the compiled entry imports it directly. A runtime that cannot load prints `WARN config: diagnostics unavailable: <reason>`.
  - `self-update.js` / `update-lock.js` - `omo update` for npm/bun installs. On Windows a manager failure that reports a held file (EPERM/EBUSY, `NtSetInformationFile`) is retried with backoff; if it stays held, the report names the file, the processes holding it (CIM list filtered to `omo-ai`, `@code-yeongyu/*` and the held package in the global `node_modules`; EACCES is a permission failure, never retried) and one action, a bare EPERM counts only for a rename/unlink/rmdir, and only a failed run whose install can no longer be read reinstalls the previous version once; any readable version is kept (#10090).
  - `package-paths.js`, `provider-map.json`, `legacy-bun-global-migration.js`
- **agent state lives in ONE canonical directory: `~/.omo/agent`.** `bin/lib/agent-dir.js` owns that answer (`canonicalAgentDir`), and the launcher, `omo doctor`, `omo setup` and the locally installed launcher (`packages/omo-senpi/src/install/local-launcher.ts`) all resolve it from there - never by composing their own default. An explicit `OMO_CODING_AGENT_DIR` (or legacy `SENPI_CODING_AGENT_DIR` / `PI_CODING_AGENT_DIR`) still wins, and `adoptLegacyFlatState` carries state left in the pre-unification flat `~/.omo` layout forward once, so unifying the location never reads as another reset.
- `install-receipt.ts` / `launcher-provision.ts` - the standalone install receipt (`docs/reference/omo-install-contract.md`). The installer scripts in `packages/get-worker/scripts/` write `.omo-install.json` beside the launcher and `~/.omo/install.json`; `provisionLauncher` runs on every compiled launcher start, before the `--version` fast path, and `reconcileInstallReceipts` rewrites a receipt that names this launcher and no longer states its version. That one start is how the installers' and `omo update`'s closing `<launcher> --version` leave the receipt true, an update run by an older release included. It never creates a receipt, never touches one that names another launcher, and never throws into the start.
- `bin/omo-agent-toolkit.js` - internal delegate to the staged toolkit runtime, NOT an npm bin
- `test/` - package-contract and launcher tests; `pty-signal-qa.py` is the real-surface QA harness
  (boots the real chain on a pty whose session leader outlives the launcher, SIGTERMs the launcher,
  asserts the engine ran its own graceful shutdown and left no survivor)

## CONVENTIONS

- ESM (`"type": "module"`); local JS imports use explicit `.js` extensions; Node built-ins via `node:` prefix.
- Runtime requires Node >= 24; tests run under Bun.
- Paths derive from `import.meta.url` + the agent-dir helpers — never recompose home-directory defaults elsewhere.
- Setup is plan/classify/consent/write oriented; SQLite stores are read-only inputs.

## COMMANDS

```bash
bun run build:omo-native                 # stage plugin payload (repo root)
bun test packages/omo-native/test        # package tests (repo root)
bun check --no-script --all -p packages/omo-native/tsconfig.json
node packages/omo-native/bin/omo.js --version   # entry smoke check
python3 packages/omo-native/test/pty-signal-qa.py packages/omo-native/bin/omo.js /tmp/qa.txt   # launcher signal QA (bun chain wherever bun is installed; OMO_RUNTIME=node for the node chain)
```

Release mechanics and the beta-channel contract: `docs/reference/omo-ai-publishing.md`.

## omo daemon

`bin/lib/daemon.js`: `omo daemon run|adopt|status|stop [--drain] [--all [--wait [--timeout <s>]]]|handoff|gc [--prune-store-index]|rollback-prepare`, a thin wrapper over the engine's `senpi host`. `run` maps to the engine's `ensure` of the operator daemon on `rpc.sock` (there is no `attach`: a terminal never joins a host, and `adopt` moves a host session into a terminal instead), then sends that daemon senpi's `warm` through the thread SDK (`warmDaemon`) so it loads omo with no session open and declares the #13037 delivery consumer; a refused or failed warm prints one stderr line and the run still exits 0; `status`, `gc`, `handoff`, `stop --all` and `rollback-prepare` cover every endpoint (the operator daemon, each session's `p-*` task host, each Desktop `i-*` thread host) through `daemon-operations.js`, `daemon-status.js` and `daemon-rollback.js`. `--foreground` on any subcommand exits 2 before the engine is called (after the unknown-subcommand check and the win32 refusal, which exits 4), because the engine host always detaches; `--persistent` is accepted and ignored. Exit codes 2/3/4/5 live in `daemon-args.js` with the flag sets and argv helpers; the `omo doctor` lines come from `daemon-doctor-report.js`. The compiled entry re-runs ITSELF with `host ...` to reach the engine (process.execPath is omo there). Reference: `docs/reference/omo-daemon.md`.

Terminal (`endpoint_kind: "tui"`) rows: `daemon-status.js` renders them `tui <name> pid <n> cwd <path>` and counts them in `aggregate.terminals`, never as live hosts; `daemon-operations.js` `operable()` keeps every lifecycle command (handoff, `stop --all`, its wait) off them, and handoff prints them skipped. `gc` stays the plain `host gc`, which already reaps a dead terminal by evidence (senpi has no `--kinds` CLI option). `omo daemon adopt <session> [--interrupt] [--force] [--json]` (`daemon-adopt.js`): locate through the thread SDK (alive on an `rpc_host` endpoint), senpi `release_session`, refusal -> exit 4 (`turn_active`, `attached`, `session_busy`, ..., "already a terminal session"), 3 (not found, not served, `unknown_session`), 5 (`release_failed` twice); `release_failed` then `unknown_session` counts as released. The launcher then runs the interactive launch on `--session <path> [-- <dropped user messages>]` in the session's cwd (the `{ launch, cwd }` outcome); blank messages are dropped. Everything after `--` is message text: the compiled entry's argv scans (`compile-args.ts` `launchOptions`, used by `buildSenpiArgs`, the banner gate and `isInternalSupervisorLaunch`) read only the options before it, so a replayed `--no-extensions` cannot start the adopted session without the plugin.

## omo thread

`bin/lib/thread.js` (+ `thread-args.js` parser and `THREAD_EXIT`, `thread-output.js` human lines): `omo thread list|send|read [--json]`, a thin wrapper over the plugin's thread SDK (`plugin/runtime/thread-sdk/sdk.js`, omo-senpi `components/thread/sdk.ts`) run as `cli:<uid>`; an unexpected exception answers fixed text and its details go only to the owner-only log `thread-unexpected-log.js` writes under the agent dir, which the message names (B8, #14951); `loadThreadSdk` also hands the SDK the thread client sidecar's `createCliRemoteSurface` (its alias sign-in from `extensions/omo-device-account.js`, loaded on first alias use), so `omo thread read` resolves an alias or another device's thread as `thread_read` does, and keeps the local-only read when the sidecar does not offer it; it never starts a host, and endpoints are enumerated through the same engine call `omo daemon status` makes. `node:sqlite` is probed with a lazy import before the SDK loads (a runtime without it exits 4; `sqlite-import-discipline.test.ts` covers the file). An absent flag reaches the SDK as an `undefined` field, which every SDK method reads as absent. A `--mode` value outside its set and an empty `send` text are usage errors, and with `--json` every CLI-side failure (usage, win32, no `node:sqlite`) still prints one error JSON value. Exit codes: 0 ok, 1 refused as data, 2 usage, 3 `device_unavailable`, `device_service_unavailable` or `signed_out`, 4 win32 or no `node:sqlite`, 5 `internal_error`. The `--json` shapes are a contract: `docs/reference/omo-thread.md`.

`bin/lib/host-status.js`: `omo host status --all` (launcher and compiled entry) is the engine's inventory with `last_activity_at` added to each `tui` row (the plugin thread SDK's `readSessionFacts(owner.session.path).updated_at`, else `null`); the compiled entry marks its self re-run with `OMO_HOST_STATUS_RAW=1` so the engine call is not enriched again. Reference: `docs/reference/omo-daemon.md`.
