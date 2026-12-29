# omo-native

Distribution package for the Senpi-based native edition. It publishes npm package `omo-ai` (bin `omo`): a prerelease version goes to the `beta` channel, a stable one to `latest`. The launcher in `bin/` runs the exact-pinned `@code-yeongyu/senpi` CLI with `--extension <pkgRoot>/plugin`. `plugin/` is the staged omo-senpi payload built by `bun run build:omo-native`; it is gitignored and never committed.

The npm package ships all of `bin/` and `plugin/`, so do not put development notes, AGENTS.md files included, under `bin/`.

There are two entry points. Check both when you change launcher behavior:

- npm and Bun installs start at `bin/omo.js`, with the logic in `bin/lib/`.
- The standalone binary starts at `compile-entry.ts` and skips the npm shebang and the runtime probe.

## Startup order (`bin/omo.js`)

1. Import `private-fds.js` first. It captures the descriptor table before any helper spawns.
2. `applyOmoHomeFlag()`, so everything after it resolves the omo home the caller chose.
3. `cleanupLegacyServiceCredentials(...)`, before help and before any runtime handoff.
4. `hostHelp(...)`, which may answer and return.
5. `ensureBunBinShim(...)`, then `maybeReexecUnderBun(...)`, then command dispatch.

## Choosing the runtime

- On POSIX, line 2 of `bin/omo.js` is a shell launcher that tries Bun, then Node, and exits 127 if neither exists. `OMO_RUNTIME=node` skips Bun. Keep that line unformatted; `.prettierignore` covers the file.
- `ensureBunBinShim` swaps only line 1 for `#!/bin/sh`, so `omo` starts without Node on PATH. It touches only this user's regular file at `<pkg>/bin/omo.js`, never a symlink target outside the package, and a failure never blocks the launch (#15865). Windows keeps the shipped Node shebang because package managers generate their shims from it.
- `bin/lib/bun-runtime.js` holds the whole policy, with the floor in `BUN_MIN_VERSION` (#9563). A Bun the user chose (`OMO_RUNTIME=bun` or a Bun global install) that is too old is refused with an upgrade message. Any other old Bun is skipped silently for Node.
- A process already on an old Bun hands off to a real Node with `OMO_RUNTIME=node`, which prevents a loop. A shim that resolves to Bun does not count as Node.

## Handing off to the engine

- On POSIX the launcher prefers `execve`, keeping the same PID. It uses a child process on Windows, when `privateFdHandoff` supplies descriptors, when `execve` is missing or fails, and for captured stdout.
- `omo remote attach` always uses a child, because the launcher must keep serving the endpoint.
- Keep `bin/lib/child-process.js` asynchronous. With `spawnSync` no signal handler runs, so a terminated launcher dies at once and orphans the engine.
- The launcher forwards `SIGTERM` and `SIGHUP`, but only waits on `SIGINT`, which the terminal already sent to the child. It re-raises the signal if the child outlasts `OMO_SIGNAL_GRACE_MS`. `SIGUSR1` and `SIGUSR2` are relayed without starting that timer.
- The launcher passes a `SENPI_BRAND` profile so the engine presents as omo. It answers `--version` and every self-update spelling itself.

## State and credentials

- Agent state has one location, resolved by `canonicalAgentDir` in `bin/lib/agent-dir.js`. The first nonblank of `OMO_CODING_AGENT_DIR`, `SENPI_CODING_AGENT_DIR` and `PI_CODING_AGENT_DIR` wins; otherwise it is `<omo home>/agent`. The launcher, `omo setup` and `omo doctor` all use this function; do not compute the path anywhere else.
- `--omo-home <dir>` (the last one before `--`) sets `OMO_HOME`, which defaults to `~/.omo`.
- `legacy-service-credentials.js` deletes a plaintext credentials file that an older build left behind. Never use a local file to identify a device for remote revocation.
- The compiled `__kill-guard` path must not migrate state.
- Setup works as plan, classify, consent, write. Other tools' SQLite stores are read-only inputs.

## Launcher modules (`bin/lib/`)

- `engine-prepare.js`: prepares the installed engine at postinstall and again before every engine start, because install scripts are often blocked (#8713). A failure warns and never blocks the launch.
- `launch-spec-mode.js`: strips group and world write bits from `plugin/daemon-launch-spec.json`. The task host refuses a writable spec, and package extraction applies the installer's umask (#9208). Change only a regular file this user owns, and never follow a symlink. `omo doctor` reports a spec the host would still refuse.
- `diagnostics.js`: the one implementation behind the SDK `diagnostics` namespace. `omo doctor` (`doctor.js`) only parses arguments, calls it and renders, for both entry points. Its contract is `diagnostics-contract.d.ts`.
- `engine-processes.js` and `reapStaleEngines`: terminate only pids that were named explicitly and are still stale at request time. Pattern-killing is forbidden.
- `setup-detect-cache.js`: the interactive launch reads a cached setup suggestion and never waits for detection. Only the detached `setup-detect-refresh.js` child writes that cache. `omo setup` and `omo doctor` always detect live.
- `category-coverage.js`, `config-doctor.js`: the category and configuration lines of `omo doctor`, run through the staged bundle `plugin/runtime/category-coverage/index.js`, which `build:omo-native` builds from `category-coverage-entry.ts`. Coverage prints nothing on error.
- `self-update.js`, `update-held.js`, `update-lock.js`: `omo update` for npm and Bun installs. On Windows a held file is retried and its holders are named. Never treat `EACCES` as a held file; it is a permission failure that no retry fixes. The previous version is reinstalled only when no installed version can be read any more (#10090).

## Standalone install receipt

`install-receipt.ts` and `launcher-provision.ts` keep `.omo-install.json` (beside the launcher) and `~/.omo/install.json` true. The contract is `docs/reference/omo-install-contract.md`.

- `provisionLauncher` runs on every compiled launcher start, before the `--version` fast path. The installers and `omo update` rely on that by finishing with `<launcher> --version`.
- Its order is the main payload, the copy of the executable, the receipts, then the bundled Windows shell. The shell is optional and can fill the disk, so keep it last: a refused shell write is reported and retried on the next start, and a shell file that is lost later is put back once per build. The next loss is reported once, and the engine names the file whenever a command needs it. The launcher compares installed shell files by size only, because hashing 76 MB at every start is not worth it. The engine compares their content with its pin once per install, and again when a size or a time changes, and names a damaged file at the next command. A failure in the main payload or the copy, or embedded bytes that differ from the manifest, stops the start.
- No file is written in place: `installFile` and the copy of the executable write a temporary file and rename it, so a killed start leaves nothing partial under a final name. On Windows an existing executable is compared byte for byte once and `omo.exe.verified` records the result; a wrong one in use is renamed aside, because Windows refuses to replace it (#7443, #17803).
- The receipt step never creates a receipt, never edits one that names another launcher, and never throws into the start.

## `omo daemon`

`bin/lib/daemon.js` is a thin wrapper over the engine's `senpi host`. Commands, flags and output are documented in `docs/reference/omo-daemon.md`; exit codes are `DAEMON_EXIT` in `daemon-args.js`; the daemon lines of `omo doctor` come from `daemon-doctor-report.js`.

- `run` ensures the operator daemon and then sends it `warm`, so omo loads with no session open. A failed warm prints one line on stderr and still exits 0.
- `status`, `gc`, `handoff`, `stop --all` and `rollback-prepare` cover every endpoint, not only the operator daemon.
- Terminal rows (`endpoint_kind: "tui"`) are not hosts. `operable()` in `daemon-operations.js` keeps every lifecycle command off them.
- `adopt` moves a host session into a terminal; there is no `attach`. Everything after `--` in the resumed launch is message text, so argument scans must read only `launchOptions(...)` (`compile-args.ts`). Otherwise a replayed `--no-extensions` starts the session without the plugin.
- The compiled entry reaches the engine by running itself with `host ...`. `OMO_HOST_STATUS_RAW=1` marks the inner `omo host status --all` call so its rows are not enriched twice.

## `omo thread`

`bin/lib/thread.js` wraps the plugin's thread SDK (`list`, `send`, `read`, `close`, `resume`, `restart`), running as `cli:<uid>`. The `--json` shapes are a contract: `docs/reference/omo-thread.md`. Exit codes are `THREAD_EXIT` in `thread-args.js`.

- It never starts a host.
- With `--json`, every failure on the CLI side must still print one JSON error value.
- An unexpected exception prints fixed text. Its details go only to the owner-only log written by `thread-unexpected-log.js` (#14951).
- Import `node:sqlite` lazily, because a supported runtime may lack it. `sqlite-import-discipline.test.ts` checks this.

## Conventions

- ESM only. Local JavaScript imports use explicit `.js` extensions, and Node built-ins use the `node:` prefix.
- Derive paths from `import.meta.url` and the agent-dir helpers.
- `packages/omo-senpi/src/install/local-launcher.ts` generates a launcher that can outlive the checkout, so it copies these runtime rules instead of importing them. When you change the rules, update it and `local-launcher-home.test.ts`.

## Commands

Run these from the repository root.

```bash
bun run build:omo-native                 # stage the plugin payload
bun test packages/omo-native/test
bun check --no-script --all -p packages/omo-native/tsconfig.json
node packages/omo-native/bin/omo.js --version   # entry smoke check
python3 packages/omo-native/test/pty-signal-qa.py packages/omo-native/bin/omo.js /tmp/qa.txt   # signal QA; OMO_RUNTIME=node covers the Node chain
```

Run the signal QA after changing the handoff or signal code: it checks that a terminated launcher lets the engine shut down and leaves no survivor. Release mechanics and channels are in `docs/reference/omo-ai-publishing.md`.
