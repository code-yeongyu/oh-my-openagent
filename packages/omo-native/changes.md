## 2026-12-30 - Keep a running Windows runtime whole (#18208)

Windows renames a directory while a program in it runs, so the rename was no in-use check. Pruning now tries to open the runtime's programs for writing, before the rename, after it, and before it clears an abandoned `.prune-*` folder. The launcher is deleted first, so a runtime that starts in between stays whole.

## 2026-12-20 - Load command handlers only on their routes (#17372)

The package entry selects the home directory, runs legacy cleanup and handles help before importing command handlers. On Bun, host and daemon help each loaded 13 modules instead of 108 in an isolated launch.

## 2026-12-28 - The compiled start prints its banner first (#18095)

`showStartupBanner` in `startup-banner.ts` prints the banner, and the loading line of an interactive start, as soon as the embedded manifest is read: before provisioning, the trust stage and the re-execs. `OMO_STARTUP_BANNER_SHOWN` keeps the re-executed processes silent, and `takeStartupBannerShown` removes it before the engine starts. A start whose first argument is a single bare word may be a command, so its banner is still printed once no command has answered.

## 2026-12-25 - Provisioning leaves nothing partial under a final name (#17910)

`materializeProvisionedExecutable` moved to `provisioned-executable.ts`. On Windows it copies to a temporary file and renames it, compares an existing file byte for byte once (`omo.exe.verified` keeps the answer), moves a wrong file that is in use aside and retries a refused rename for about 3 seconds. `provisionEmbeddedRuntime` writes main files through `installFile` in `provisioned-file.ts`, as the shell pass does, and withdraws another build's marker first. The sweep of temporary files runs at every start, entry by entry, and never through a link. `bundled_shell_removed_again` is now `bundled_shell_missing_or_changed_again` and is printed once per build.

## 2026-12-22 - Optional bundled shell pass in runtime provisioning (#17368)

`provisionBundledShell` unpacks `native/shell/**` as the last step of `provisionLauncher`, after the main payload, the
copy of the executable and the install receipts. Each file is written to a temporary name and renamed, and
`native/shell/<host>/.provisioned` appears only when every file is in place. A start skips the pass when that marker matches
and every shell file still has its size. A file lost under a valid marker is put back once per build, recorded in
`.restored`; a later loss is only reported until the folder is deleted (#17717). A pass first removes the temporary files
that ended processes left in that folder. A manifest entry may name a zstd-compressed `stored` asset; both the stored and the unpacked bytes are
checked. Bytes that differ from the manifest still stop the start.

## 2026-12-20 - Refresh remote conversation clients (#17412)

Regenerated the bundled clients so they release stopped watches on reused connections.

## 2026-12-20 - Retry invalid flat settings after repair (#17453)

When the destination is missing, adoption checks that settings contain a JSON object before copying them. Other eligible files still transfer on the first launch.

## 2026-12-20 - Check socket ownership before rollback (#17446)

Rollback exits 3 before writes unless each planned socket reports no live generations or claims. An unreachable endpoint can still confirm that it has no owners.

## 2026-12-20 - Keep setup progress local to each call (#17441)

The SDK tracks each apply independently and preserves the original error for `omo setup`. A failed plan no longer inherits progress from an earlier apply.

## 2026-12-20 - Keep distinct rejected builds on versioned updates (#17437)

The versioned installer assigns each rejected build a numeric suffix later than the last retained failure. Cleanup keeps the two newest rejections even when the clock repeats.

## 2026-12-20 - Check all hosts before a waited stop (#17434)

The launcher checks ownership and reachability before sending a stop. If the inventory check fails, the command exits 3 instead of stopping only one daemon or silently skipping a live host.

## 2026-12-20 - Wait for explicit host drain evidence (#17429)

The launcher retries unreadable status polls until it sees no live generations or claims. If the last poll cannot establish ownership by the deadline, the command reports `TIMEOUT: status unknown` and exits 3.

## 2026-12-20 - Pin Senpi 2026.12.20-7 (#17371)

The native package uses the engine with separate model and account reset windows. Service auth was rebuilt against that version.

## 2026-12-20 - Pin Senpi 2026.12.20-4 (#17340)

The native package installs the release that retries temporary provider errors. The service auth bundle was rebuilt against the same engine.

## 2026-12-20 - Resolve remote targets in a cold launcher (#17335)

Remote session commands and attach now pass the standalone launcher's provisioned runtime directory to the thread client. The npm launcher continues to use its package import map. Cold-launch tests exercise both distributions against an isolated device service.

## 2026-12-20 - Pin Senpi 2026.12.20-3 (#17334)

The native package now installs the release with the model-scoped failover persistence fix. The service auth bundle was rebuilt against the same engine.

## 2026-12-20 - Bump the Senpi runtime to 2026.12.20-2 (#17331)

OmO now pins the published Senpi 2026.12.20-2 release across its native, OpenCode, Senpi adapter, and task packages, with regenerated plugin/SDK artifacts and EQ goldens.

## 2026-12-20 - Keep release-CI macOS parity off the hosted queue (#17318)

Release-CI's native macOS parity now uses the same InstaBox exception as the combined legs, and the start watchdog retries transient GitHub API 5xx responses before cancelling a run.

## 2026-12-20 - Make the temporary omo-ai publish bypass explicit (#17310)

The release workflow can bypass a transient `omo-ai` trusted-publisher outage only when an operator names `skip_omo_ai=true` for a beta. Wrapper and platform publication remains fail-closed, and latest or `get.omo.dev` channel movement is refused.

## 2026-12-20 - Keep the macOS Keychain helper at one path (#17303)

Find the signed helper beside the launcher and pin it outside temporary directories. Account and remote commands now distinguish a device held by the local service from a usable CLI sign-in.

## 2026-12-19 - Suggest signing in after removing legacy credentials (#10768)

Both launchers clean up the selected home before handling help or handing off to a runtime. Only the launch that successfully removes the file can print the reminder on stderr. Protocol modes, non-interactive runs and later launches do not print it. The compiled kill check still leaves the home alone.

## 2026-12-19 - Allow slow Windows trust imports without treating a header as a CA bundle (#17264)

`trust-stage.ts` gives long-lived Windows sessions the same 20-second cap as network commands. `trust-acquisition.ts` shares the cap with the deadline clamp. A fresh launch reads the current OS selection instead of reusing roots that may have been distrusted. Short non-network launches and other platforms keep their budgets.

The pinned engine now hands off a zero-certificate generation without a native extra path. `trust-generation.ts` does not recover unexpected loaded roots as user input if that handoff fails verification. `trust-stage.ts` refuses conflicting Windows path spellings. A fallback directory that cannot be represented in a directory list is removed on refusal. Compiled child tests cover empty imports, timeouts, explicit user and server certificates, and verified re-adoption.

## 2026-12-18 - Preserve offline command refusals (#17090)

The CLI and native SDK now recognize the local service's offline reply. The CLI exits with status 3 for this refusal.

## 2026-12-18 - Defer local unit checks until the service returns status (#17143)

A successful status still includes the session host and device service units. A refusal no longer spawns the nested daemon status command or queries the service manager for those fields.

## 2026-12-18 - Sign-in can poll a caller-minted device code (#17088)

The account service lets a device-flow token approve a device code only when the code's recorded starter is a live device of the same account and person, and it records the starter from the token on the `/v1/device/code` request. When the Dori desktop app started `omo account sign-in` for a local Dori, omo minted the code anonymously, so the owner's app page could not approve it and the owner was asked for a second approval (sisyphuslabs/dori-web#3868). The owner's token must not reach the omo child, so the app now mints the code itself. omo only finishes the sign-in:
- `packages/omo-native/account-sign-in.ts` accepts `deviceCode` (the service's `deviceCodeSchema`) in the `--stdin` JSON line; combining it with `replace` is refused.
- `SignInRequest.minted` and `DeviceLoginOptions.minted` carry it, and `authorizeDevice` skips the mint and polls that code with this machine's freshly generated keys.
- A `machine_exists` answer goes back to the caller rather than being answered with a new anonymous code.

Tests in `packages/omo-native/test/account-sign-in.test.ts` check that a caller-minted code mints nothing, polls exactly that code, sends no authorization, and keeps the device code out of stdout. They also check that `machine_exists` mints nothing new, and that `replace` together with a code, or a malformed code, is refused before any request.

## 2026-12-17 - keychain helper creates missing store ancestors (#17062)

`ensure_parent()` in the keychain helper still makes the store's parent with one `mkdir` first. When that fails with ENOENT, it walks from the password-database home with `mkdirat` and `openat(O_DIRECTORY | O_NOFOLLOW)`, making each missing folder (`~/Library` 0700, `Application Support` 0755, `OmO` 0700) and refusing an existing ancestor that is a symlink (`symlink`) or belongs to someone else (`parent`). `dedicated_check_parent` is unchanged. Before this, a user without `~/Library/Application Support` (no login at the screen yet) got `store-refused / mkdir` (#17060).

## 2026-11-05 - Launcher protocol modes: --hand and --headless (#12458)

New `bin/lib/mode-flags.js`: `ENGINE_PROTOCOL_MODE_FLAGS` (`--hand`, `--headless`, senpi#5840) and `isEngineProtocolMode(args)`, which reads flags before `--` only. The launcher's interactive gate (`isInteractiveDefault`) skips the banner and the setup-suggestion read for them, and `herdr-agent-hint.js` treats them as non-interactive, so a hand or headless host started in a herdr pane is never named as an agent. Engine argv is unchanged: `--extension <plugin>` plus the user's flags.

## 2026-12-10 - omo thread, omo remote and omo daemon adopt read device_unavailable (#16510)

`bin/lib/thread.js` and `bin/lib/daemon-adopt.js` exit 3 (unavailable / not running) on `device_unavailable`; `remote-local.ts` keeps its `service_not_installed` and connect-phase guidance on that code, and `remote-topic.ts` counts it as unreachable. The generated `remote-sdk`, `omo-sdk` and `service-auth` bundles and their declarations are rebuilt from the renamed source.

## 2026-12-14 - Show the device service database size (#16241)

The launcher reads the file size from the configured device service directory without opening SQLite or contacting the service. The count excludes the write-ahead log.

## 2026-10-05 - `omo doctor` reports an unresolvable agent prompt_append value (#9560)

`configDoctorLines` (`config-doctor-runtime.ts`) read only `omo-config-core`'s loader view, which never runs the
omo-senpi `agents.<name>.prompt_append` resolution, so a `file://` value that cannot be read stayed invisible:
the loader accepted it, the extension dropped the append and reported a diagnostic, and `omo doctor` printed
nothing. Doctor now emits those diagnostics as
`WARN config: <file>: agents.<name>.prompt_append could not be resolved (<reason>): <value>` through the same
`loadSenpiOmoConfig` resolution the extension runs (exposed as the `@oh-my-opencode/omo-senpi/config-resolution`
subpath), and a resolvable value adds no line.

## 2026-10-01 - `omo update` on npm 11+ explains the allowScripts notice and never passes `--allow-scripts` (#9281)

npm 11+ ends a global install with a notice that some packages have install scripts not covered by `allowScripts` (npm 12
blocks them, npm 11 runs them), and its suggested command fails because it has no package name. The update argv stays
`npm i -g <spec>` on every npm version and never passes `--allow-scripts`. npm keeps the inherited terminal (colour and
progress); `omo update` points `npm_config_logs_dir` at a fresh temp directory and reads npm's own debug log there on
every path (success, failure, signal), because npm writes the same `install-scripts` warning lines to it. The directory is
removed afterwards, except when npm exits non-zero and wrote a log there: its error output points at that log, so a
failed install keeps it. A signal or timeout leaves no pointer, so that path removes it too, including the path where `runChild`
re-raises the signal on `omo` itself (`onBeforeSignalExit`). If the temp directory cannot be created, npm runs exactly as
before with no guidance, and a cleanup failure never changes the exit code. The package names come from those lines:
`omo-ai` (its own postinstall; the launcher prepares the engine on first launch), `esbuild`, `@google/genai` and
`protobufjs` are described as not needed by omo ("blocked, omo works without them" on npm 12, "ran, informational" on npm
11), any other package gets a neutral line saying omo has not reviewed it, and the reinstall hint with the package spec
is unchanged. No notice, no message. The bun path is untouched. On Windows the same logs directory is used across the
held-file retries (#10090). The npm path lives in `bin/lib/install-global.js` (the global package-manager half of
`install.update`) and the notice reaches `omo update` as an `install_scripts` progress event.

## 2026-11-25 - omo remote model says when a switch waits for compaction (#14997)

`omo remote model` prints that the session switches at its next compaction, names the model it stays on until then, and says when an asked thinking level was not sent. The `--json` answer carries `model_switch`, `in_effect` and `pending`; a held switch exits 0, `not_applied` and `idempotency_uncertain` exit 1.

## 2026-12-04 - `omo remote topic` (#16192)

`remote-topic.ts` parses `send` and `watch`, reads a `-` body from stdin, and reaches the topic core through the remote module's `admin` entry. Both launchers route `omo remote topic` before the general `remote` handler, so the code shared with the sign-in runtime carries no topic code.

## 2026-11-25 - The install namespace as typed calls (#14985)

`bin/lib/install-calls.js` holds one body per install operation; each takes its input, then its ports as one argument with real defaults, and answers a typed value or failure without printing, exiting or reading a terminal. `self-update.js` (`runSelfUpdate`), `setup-import.js` (`runSetup`), the launcher's `--version` and the compiled entry render those answers byte for byte; `compiled-update.ts` keeps `compiledUpdate` as the renderer of the compiled edition's update. `install.setup.apply` with `consent: "each"` asks `decide` once per pending stage before that stage writes. The setup plan carries a typed summary whose phrases `summaryPhrase` builds from the same fields, and typed `{ key, value }` entries for the dry-run and count lines (`setupEntryText`); it never holds the stage plans, file bytes or keys. The launcher's unreachable `setup` branch and `updateVersionedInstall` are removed.

## 2026-12-04 - Adapt endpoint inventory and withdrawal in the native CLI (#16194)

The remote command lists endpoints and forgets one through the published SDK
root, loaded only when that command runs. It reads no account and carries no
additional relay client.

## 2026-11-29 - the device service client lists and withdraws registered agent dirs (#15666)

`DeviceService` gains `endpoints()` (`endpoints.list`) and `unregisterEndpoints()` (`endpoints.unregister`). The SDK calls and the `omo remote endpoints` command on top of them are a follow-up (#15665). Fixes #15665.

## 2026-11-29 - `omo account sign-in` redeems a device invite (#15631)

`--stdin` takes `{"via":"invite","step":"keys"}` (fresh device keys, the private halves in an owner-only file in the account home, `invite_keys` printed) and `{"via":"invite","invite","issuer"}` (the redeem proof, the credential stored, the device service set up). `--check` answers `{"event":"ready","via":["code","invite"]}`. `omo account devices revoke` uses the shared `service-auth/devices.ts` `revokeDevice`.

## 2026-11-16 - `omo remote interrupt` names the background jobs it stopped or left running

`remote-render.ts` `sessionVerbLines`: an `interrupt` that stopped a turn adds `Stopped <n> background job(s): <description or id>, ...` and one `Could not stop background job <description or id>: <reason>.` line per failure. A `not_supported` result (an engine before senpi's `interrupt { background }`) adds `Background jobs that turn started were left running: the engine on <label> cannot stop them.`. `interrupted: false` still prints only `Nothing was running on <label>.`. Test: `test/remote-cli.test.ts` "interrupt without --json names the background jobs it stopped or left".

## 2026-11-27 - Recover refuses on a device that already syncs (#14464)

`omo sync recover` answers that the device is already part of memory sync instead of recovering it again, and turns sync on through the recovery engine's own recover-then-turn-on path.

## 2026-11-22 - Thread train 11 (#14623)

omo thread keeps list, send and read (#14319):

`bin/lib/thread.js`: the binding verbs, `report`, `answer`, `outbox`, `ack`, `send --binding` and the author flags are removed; a removed verb is an unknown subcommand (exit 2).

## 2026-11-20 - omo sync status (#14437)

- `sync-status-cli.ts` collects the report (`collectSyncStatus`, one typed section per source) and renders it (`syncStatusLines`). Joined = a live trust pin under `trustAnchorDir`; switch = `isDeviceSyncOff`; devices come from `service-auth/devices.ts` `listLiveDevices` (the same read and schema `omo account devices` uses; it parses `syncing`), exposed on `SyncContext.listDevices`.
- `sync-engine-status.ts` reports engine presence only: the operator socket (`resolveTaskHostSocket`) is read with senpi-task's shared `probeSocket` (the host liveness probe): `no_engine` when absent, not a socket, or refused; `running` when a connect succeeds; `unreadable` with the reason for a permission error or a host that does not answer within 2 s. The probe closes without sending a request, so it neither authenticates nor attaches; on POSIX the supervisor still counts the connection as activity, so it resets an idle engine's idle-exit clock. The engine answers `omo.memory.sync.status` only inside a session, and attaching to read it would resume and re-park another surface's session, so the engine's sync details are not read here: code-yeongyu/senpi#7107 tracks the session-less read and #14456 wires it into this command.
- `sync-cli.ts` (399 lines) is split by verb: `sync-recover-cli.ts`, `sync-approve-cli.ts` and `sync-void-notice.ts`.

## 2026-11-21 - `omo account sign-in` (#14513)

`account-cli.ts` / `account-sign-in.ts`: the machine-interface verb `sign-in [--stdin|--check]` prints one JSON object per line (`code`, then `signed_in` or `refused`) and nothing else on stdout; the interface's description says this verb alone widens one line to lines. The origin comes from `OMO_SERVICE_API_URL`; there is no origin flag.

## 2026-11-20 - the brand profile names the plugin the launcher prepends (#14467)

`bin/lib/engine-environment.js` `brandProfile()` and `compiled-environment.ts` add `extensions: [<plugin dir>]` to `SENPI_BRAND`: the exact path `spawnSenpi` / `buildSenpiArgs` pass with `--extension`. senpi's attach plan (senpi#6914) refuses every `--extension` on a start that attaches to a host-held session, and the brand field is how it tells the distribution's own plugin from a user flag (#14465). Older engines ignore the key.

## 2026-11-19 - omo update for the side-by-side versions layout (#14256)

- `versioned-install.js`: `findVersionedInstall` recognises `<versions>/<ver>/node_modules/omo-ai` with `<versions>/current` linking into `<versions>`; `updateVersionedInstall` bun-installs the same package.json shape into `.stage-<ver>-<pid>`, rewrites the `omo` wrapper to the new dir, renames it to `<ver>`, runs it, writes `.complete`, then renames a fresh symlink over `current`. A failed install or a dir reporting another version never becomes `current` (`.failed-<ver>-<ts>`).
- A target dir another writer already installed is adopted when it runs the target (no reinstall, `.complete` added); a live `.stage-<target>-<pid>` of another installer stops the update; `versioned-leftovers.js` keeps the 2 newest `.failed-*` and removes stages whose pid is gone. The `omo` wrapper is generated from its template for the new dir.
- `path-omo.js`: the first executable `omo` on PATH and its `--version` line; a mismatch after the switch exits 1 naming both paths (#12022).
- `self-update.js` chooses the versioned layout before the npm/bun target; `RunOptions` gains `cwd`.

## 2026-11-17 - omo sync disable (#14093)

- `sync-cli.ts`: `omo sync disable` turns memory sync off for this device through `disableSync`; exit 0 with the off line, exit 1 when the service refuses or the device is signed out. `bin/lib/service-auth.generated.js` is rebuilt.

## 2026-11-17 - opt-in OmO keychain for Macs whose login keychain stays locked (#14033)

`keychain-helper`:
- New `store` request field and the `store-create` / `store-activate` / `store-deactivate` / `store-erase` verbs (`dedicated.c`, `dedicated-lifecycle.c`, `store-select.c`).
- The store is `~/Library/Application Support/OmO/credential-keychain` (`0700`) with a `0600` keychain and key.
- Store-less requests are refused while it is active. Items there get an any-application ACL.

`account-store.ts` adds `omo account store`. `keychain-helper-doctor.js` adds a `credential store` line. The service-auth `store-binding` chooses the store per call and has no helper-less path while it is active (#13116).

## 2026-11-17 - omo thread and omo remote print the thread field (#14056)

- `bin/lib/thread-output.js`, `remote-render.ts`, `remote-session-verbs.ts`: `omo thread list|send` and `omo remote open|send` read and print `thread`; `omo remote open --json` answers the flat `thread_create` shape.

## 2026-11-17 - omo login replaces this computer's earlier device on machine_exists (#14055, fixes #14032)

`device-flow.ts` `loginDevice`: on `machine_exists` it calls the new `replaceDevice` option with the refusal's `detail` (`deviceId`, `deviceName`, both optional, parsed in `protocol-request.ts`). If that returns true, it mints a new device code with `replace: { deviceId }` and polls it with the same keys. A second `machine_exists` (an older service that ignores `replace`) is reported as unsupported. `invalid_grant` with `detail.reason = "replace_mismatch"` is terminal. Only the device-token reply schema (`deviceTokenGrantSchema`) accepts `replacedDeviceId`; `grantSchema` and the stored credential schema do not, and `device-flow.ts` returns it to the caller. `login-routes.ts` `signInByRoute`: a browser sign-in refused with `machine_exists` gets the same decision and, when accepted, continues as a device-code replace sign-in (`loginDevice` with `replacing`). `replace-device.ts` `decideReplace` holds the three modes (`--replace`, interactive confirm with default No, a non-interactive refusal that names the flag). `commands.ts` adds `--replace` to the open command and the closed help, and `closed-device-login.ts` accepts `--replace`. The client revokes nothing.

## 2026-11-17 - the keychain helper ends with its caller; a held credential lock names its holder (#14030)

`keychain-helper/src/session.c`: the client is gone on stdin EOF or on `NOTE_EXIT` of the spawning process (parent-pid poll without a kqueue). A watchdog ends a mutating verb `limits.grace_ms` (30 s) after the client is gone and every run after `limits.lifetime_ms` (10 min), with the new exit code 5. Test builds take `--grace-ms`, `--lifetime-ms` and `--stall-mutation`. `team-core` `withLock` throws `LockWaitTimeoutError` with the holder record; `credential-lock.ts` maps it to a `SignInError` naming pid, age, lock path and action. `darwin-store.ts` `clear()` throws `HelperItemNotOwned` when both deletes are refused, mapped to `KeychainItemNotOwnedError` (carried from #13792).

## 2026-11-17 - account show names an unrecoverable refresh, and forget deletes it (#14021)

`account-show.ts` `reportedRefreshState`: `uncertain` with no `refreshAttempt`, an attempt whose `state` is `exhausted`, or one `eligibleAttempt` rejects is reported as `expired`. An eligible attempt stays `uncertain`. `docs/reference/cli.md` documents the value. `keychain-helper` `verb_remove` deletes a marked item without a successful decrypt, then `/usr/bin/security delete-generic-password` if the ACL still refuses this binary. `pin.ts` keeps the verified helper at a content-hash path and does not delete it on exit. The helper error `acl` says the keychain is unlocked and this program is not on the item's access list.

## 2026-11-16 - remote usage names the bare thread id (#13825)

Review L2 of #13748 at 0571de8: `remote-session-args.ts` `parseTarget`'s usage error names `<device>/<session>` or the `thread_id` open printed; `docs/reference/remote-sessions.md` says a bare id resolves through the account listing, which can lag a session opened a moment ago, so right after `open` the device-qualified form is the one to use. Review LOW of #13748 at c09a616: `remote-session-verbs.ts` `openOn` puts `model {provider, id}` from `--model` back on the `--json` result (the one-open launch profile had dropped the field the old `set_model` step set); `test/remote-cli.test.ts` and `test/remote-id-contract.test.ts` assert it.

## 2026-11-16 - omo remote open takes the launch profile, a worktree and a first prompt (#13748)

`remote-session-args.ts`: `--model provider/id` (checked), `--thinking`, `--worktree [--branch B] [--base REF]` (needs `--project`), `--prompt TEXT [--steer|--follow-up]`. `remote-session-verbs.ts` `openOn` passes them to `createRelaySessionHost().open`, the same create path as `thread_create`, and no longer sends a `set_model` after the open, so a refused model leaves no session. `personDelivery` is the person pipeline `send` used, now shared with `open --prompt`. `remote-permission-preset.ts` re-exports the preset list from omo-senpi's `permission-presets.ts`. Folded from #13666: `remote-session-args.ts` `parseTarget` takes a bare durable id; `remote-session-target.ts` `resolveSessionTarget` finds its device in the account listing (`not_found` / `ambiguous_target` refuse before any command) and passes `<device>/<session>` through unchanged; `remote-cli.ts` attach resolves the same way and attaches through `attachAddressed`; `send` reports the row's thread id. Tests: `test/remote-open-mode.test.ts`, `test/remote-id-contract.test.ts` (from #13666).

## 2026-11-16 - A spec with no extensions keeps its host's id; every host command the wrapper gives a spec is covered (#13729)

`compile-args.ts` `carriesLaunchProfile`: a socket host child counts as carrying its launch profile when it has `--mode rpc --multi-session --listen` and either `--extension` or `--session-runtime`. The engine's `loadHostLaunchSpec` always emits `--session-runtime`, and a spec with `core.extensions: []` emits nothing else, so before this such a host still got `--extension <execDir>/plugin` prepended while `clientRuntimeBuildId` predicted no extensions (review LOW L1 on #13700). `test/compiled-host-runtime-id.test.ts` adds that case (RED at #13700's head: 1 fail), plus the cases the review found untested (L2): `host handoff` and `host session open` get this runtime's spec, `--launch-spec=<path>` is left alone, and a `--` tail stays after the inserted spec. Must not break: RPC task and memory children still exit early through `--no-extensions`; the supervisor route (`--internal-rpc-host-supervisor`, no `--mode rpc`) still gets the plugin prefix.

## 2026-11-16 - A spec-launched host keeps its own extension list (#13700)

`compile-args.ts` `buildSenpiArgs`: a socket host child (`--mode rpc --multi-session --listen` with `--extension` paths from its launch spec) is returned unchanged, like a `--no-extensions` caller, so the host's `runtimeBuildId` and `launch_profile` match what `host ensure` predicts from the spec. `host ensure`, `host handoff` and `host session open` without `--launch-spec` get this runtime's `plugin/daemon-launch-spec.json` (when it exists), as `omo daemon` already passes it, so a spec-less ensure still starts a host with the plugin. New test: `test/compiled-host-runtime-id.test.ts` computes both ids with the installed engine's own functions.

## 2026-11-07 - Windows runtime-copy path comparison is canonical (#12769)

`isProvisionedExecutable` (`compile-runtime.ts`) compared `realpathSync()` of both paths. On Windows the JS realpath keeps 8.3 short names (`RUNNER~1`) while the running exe reports the long name, so the runtime copy started directly did not recognise itself: `planProvisionedLaunch` handed off to it again, and `handedOffLauncher` kept the copy as `launcher`, which `omo update` and runtime pruning then trust. Both sides now resolve through `realpathSync.native` (falling back to `resolve` per side); on win32 the `\\?\` prefix is stripped and the comparison is case-insensitive. POSIX stays case-sensitive.

## 2026-11-08 - Concurrent runtime prunes and a tested prune gate (#12627 follow-up)

Review notes on #12627. `runtime-prune.ts`: the leftover sweep skips a `.prune-<version>-<pid>` tree whose pid is alive (`process.kill(pid, 0)`; `EPERM` also counts as alive), because that pruner may still rename it back to a runtime in use; a tree left by a dead pruner is still removed. `ENOENT` on the first rename means a concurrent pruner took the runtime after this listing, so it counts as removed instead of reaching stderr through `reportRuntimePrune`. `compile-entry.ts`: `launchPrunesRuntimes(args, launch)` is the one condition `main()` prunes under (a launcher is set, no handoff, not `trustLaunchKind(args) === "static"`, not `isSelfUpdate(args)`), so the rule no longer depends on the prune call staying below the fast-path returns. `bin/lib/doctor.js`: `listProcesses` runs `ps -ww`, so `args` is never cut at the terminal width (BSD/macOS) before the runtime path the prune matches.

## 2026-11-06 - `omo update` replaces the installed binary, and old runtimes are pruned (#12626)

The compiled launcher hands off to `~/.omo/binary-runtime/<version>/omo`, and that runtime copy is what answers `omo update`, so the printed replace command targeted the copy. The next launch re-materialized the copy from the launcher (`materializeProvisionedExecutable`), which undid the update. `handOffToProvisionedRuntime` now passes the launcher path in `OMO_PROVISIONED_LAUNCHER` beside `OMO_PROVISIONED_HANDOFF`. `planProvisionedLaunch` returns it as `launcher`, and drops both markers. A marker that is relative or names the runtime copy is ignored. `compiledUpdate` replaces `launch.launcher`. When only the runtime copy is known (it was started directly), it prints the documented installer (`install.sh` / `install.ps1`) and exits 1 instead of a replace command the next launch would undo. Package-manager detection now sees the real install path too.

The runtime a launcher hands a real launch to prunes the runtimes older than its own through `runtime-prune.ts`, after the fast paths, so `--version`, `--help` and `update` (the installers run `omo --version`) never prune, and the engine's own re-runs of the runtime copy (no launcher) do not either. With nothing to prune it is one `readdir`. It keeps the newest older runtime for a rollback, every newer runtime, non-version entries (`RELEASE_VERSION` from `compiled-update.ts`), and any runtime a live process runs: on POSIX hosts doctor's `listProcesses` (`ps`, now exported) names it by the absolute path the launcher execs, and a listing that cannot be read prunes nothing; on Windows no process list is taken, because Windows refuses to rename a directory while a file inside it is open. A runtime is renamed to `.prune-<version>-<pid>` before it is deleted, so a racing launch re-provisions instead of running a half-deleted tree, and a leftover from an interrupted prune is removed next time. After the renames one more process listing runs: a runtime that started between the first listing and its rename still runs from the old path, so it is renamed back and kept; an unreadable second listing puts every renamed runtime back. A Windows rename refused because a file is open keeps the runtime silently; any other failure is one stderr line and never blocks the launch. On Windows a launch also removes the `<launcher>.old` the printed replace command leaves behind.

## 2026-11-07 - Claim memory sync when an RPC engine boots (#12702, part of #11997)

The launch rules live in omo-senpi `desktop-sync/bootGate.ts` `claimsMemorySyncAtBoot(args, env = process.env, runtime = process)`, exported from the device-account sidecar (`extensions/omo-device-account.js`) beside `claimMemorySyncAtBoot(take)`, so the desktop's own entry calls the same gate and claim: `--mode rpc` before `--`, not the lifecycle supervisor, a `SENPI_PRIVATE_FDS` object naming `memory-sync` (a table that does not parse leaves the claim to the extension), and a process whose senpi CLI loads the agent itself. senpi's CLI re-runs the engine in a child for exec arguments or an inherited `--inspect` (`requiresIsolatedProcess()`, dist/cli.js:169-175) and may re-run a non-Bun process under Bun (`reexecUnderBunIfNeeded()`, dist/cli.js:85-122); that child would lack a descriptor the boot claim took, so the gate answers false there and the extension claims in the process that runs the agent. `bin/lib/memory-sync-boot.js` `launchClaimsMemorySyncAtBoot` adds only omo's one-shot engine commands on top. Every entry follows the contract in `bootClaim.ts` with the running engine's own senpi modules: the gate (pure, any time before the capture), `valid-cwd.js`, `private-fd-startup-release.js`, then senpi's `private-fds.js` (the capture) and `claimMemorySyncAtBoot(takeInheritedPrivateChannel)`; the take is a required parameter because the sidecar bundles its own copy of that module. The sidecar no longer captures the table when imported (its bundled `#senpi-private-fds` loads only inside `claimInheritedDesktopSync`), so the gate still sees the table. `compile-entry.ts` runs those steps in `memory-sync-boot.ts` right before importing senpi's CLI, in both branches. The npm launcher asks the sidecar's gate before sending a launch through `bin/lib/engine-boot.js`, which drops itself from argv, runs the same steps in the engine process, and imports senpi's CLI there. A failure at boot is one stderr line; the memory component's registration then selects as before. The npm `host ensure` hop that starts the engine is senpi's own CLI and is not covered here (#12705).

## 2026-11-04 - Remote attach forwards every engine record (#12261)

`remote-attach.ts` answers locally only the attach TUI's plumbing (`set_client_info`, `attach_session`, `release_attachment`, `list_sessions` for the one presented row, `subscribe_sessions`, `get_state`, `get_entries`); every other record goes to the host as a delegated `session.command {rpc}` through `RemoteAttach.command`, with `sessionId: "remote"` replaced by the attached session's id. The engine's reply is sent back verbatim on the request id; a host without delegated commands answers with the command state only (`engine_applied` -> success, otherwise `"<state>: <reason>"`). Frames the engine writes on the delegated connection are relayed after `subscribe_sessions`, and a lost reply or a closed channel becomes a warning notice. `device-service-core` gains `delegated-channel.ts` (reply and frame demultiplexing, blob reassembly with length and sha256 checks) and its vendored local API client is synced with the service's current contract.

## 2026-11-05 - Doctor reports a broken omo wrapper and duplicate omo-ai installs (#12534)

`omo doctor` now reports a generated `omo` wrapper whose cached runtime is gone, and warns when two different omo-ai installs are both on PATH. Windows `.cmd` wrappers are not covered by the broken check: they write `rem OMO_GENERATED_RUNTIME_WRAPPER` while the check looks for the `#` marker.

## 2026-11-05 - Name the OpenSSL default-file drop (#12499, part of #10762)

Design revision 11, 4.4 item 6. `readDefaultFileCandidates` takes its narrowing flags from the exported `DROP_CAUSE_NARROWING` table. On a drop, `acquireEngineTrust` records one `openssl-default-file-malformed` entry carrying `file`, `cause`, `blockIndex` and `narrowing` instead of two plain codes, and returns it as `defaultFileDrop`. `runTrustStage` prints it in the `trust ensure --json` line. `trust-diagnostics.ts` accepts that structured entry and still accepts the plain code for an unreadable file; it refuses another file name, an unknown cause, a non-integer block index or a narrowing flag that does not match the cause. `engine-trust-doctor.ts` reads the adopted generation's `diagnostics.1.jsonl` and `diagnostics.jsonl`, takes the last `import-exec` or `ensure` record of that generation, and gives `omo doctor` one INFO line: the drop, or `default-file: kept` / `unreadable`. A missing or torn log yields no line and never fails doctor.

## 2026-10-31 - Drop the Claude Code UA floor rewrite of the installed engine (#11964, part of senpi#5131)

`packages/omo-native/bin/lib/claude-code-floor.js` is deleted and `engine-prepare.js` `prepareInstalledEngine` no longer calls `floorClaudeCodeVersion`. senpi#5131 removes the `anthropic` provider's Claude Code OAuth impersonation path and with it the `claudeCodeVersion` declaration in `@earendil-works/pi-ai/dist/api/anthropic-messages.js` and the engine bundle; against such an engine the floor step threw `omo-ai: unsupported Senpi ...: no claudeCodeVersion declaration` on every launch (reported, never fatal) and had nothing left to protect. `senpi-patch.test.ts` (floor-only) is deleted; `engine-prepare-on-launch.test.ts` proves the stamp and the RPC guard without the UA fixture, and the other fixtures stop writing a fake `anthropic-messages.js`. knip entries for the deleted file are removed. Merge order: this lands before omo pins an engine that contains senpi#5131.

## 2026-10-31 - Forward Windows private pipe pairs (#11955)

The shared private descriptor inspector accepts two distinct open pipe descriptors in 5..64 on Windows, refusing aliases (including those in malformed arrays), non-pipes, and runtime IPC descriptors atomically. Pipe detection checks the file-type mode bits because Node's Windows `Stats.isFIFO()` returns false even for an open pipe. The first launcher import captures and removes the table before helper children run. Explicit engine hops preserve the pair's stdio slots, including when capturing stderr, and close owned Windows copies immediately after spawn or a synchronous spawn failure. Shells receive null declarations without either private slot. Receipt-side inherit clearing stays in senpi; the POSIX socket path from #11786 is unchanged.

## 2026-10-29 - Recover corrupt account credentials (#11832)

Unscoped forget clears the stored credential under the session lock without a read. Scoped forget compares the current device under that lock and reports unreadable ownership as a JSON refusal. Only a well-formed target argument can select scoped deletion; malformed flags are rejected before store access. Explicit adopt replacement tolerates invalid data but not OS storage failures.

## 2026-10-29 - Private descriptors survive the launcher hop (#11772)

`bin/lib/private-fd-table.js` decides whether a launch carries private descriptors: a valid `SENPI_PRIVATE_FDS` table whose integer entries are open, unshared sockets in 5..15 that are not the runtime's IPC channel; every other entry still travels as `null` so the engine keeps the name declared, and named sockets the launcher cannot forward are closed on all three paths (the npm launcher at its first import, the Bun re-exec, and the compiled provisioned-runtime handoff before it spawns), never on Windows. `bin/lib/private-fds.js` captures and removes the table at the npm launcher's first import, so its helper children never see it. `spawnSenpi`, `maybeReexecUnderBun` and `reexecProvisionedRuntime` hand off through the existing signal-aware child with those descriptors in stdio when a table is present, and keep `execve` otherwise. `reexecProvisionedRuntime` reads the table without removing it, because the compiled entry runs the engine in-process and the engine's own capture must still see it. Measured: `execve` does not keep inherited descriptors on Node 24.22 or Bun 1.4.4 in any hop/target pairing, which also dropped fd 4 presenter enrollment through the npm launcher.

## 2026-10-27 - SENPI_BRAND carries the OmO logo (#11445)

`bin/lib/brand-logo.generated.js` (written by `bun script/build-brand-logo.ts` from `.github/assets/omo-icon-light.svg`) exports `OMO_BRAND_LOGO`, the icon as a base64 SVG data URI. `engine-environment.js` `brandProfile()` and `compiled-environment.ts` put it in `SENPI_BRAND.logo`, which the engine renders on the provider sign-in result page once the pinned senpi includes senpi#4432/#4434 (2026.10.27-1 ignores it). `bun run brand-logo:check` (also in CI's committed-bundle step) fails when the module is stale; the generator normalizes the icon to LF and `.gitattributes` keeps `*.svg` LF, so a Windows checkout produces the same module.

## 2026-10-26 - Reinstall and sign-in guidance (#11390)

The launcher sets `OMO_REINSTALL_COMMAND` (`updateTarget().command`) for the engine so the plugin can name the reinstall command after `SENPI_BRAND` is scrubbed. `runThreadCommand` takes a `reinstall` step from its caller (npm: the reinstall command; compiled: the releases page). `omo update` on an install already at the channel version whose engine tree cannot be resolved exits 1 with the reinstall command. `omo sync` reads the account refusal body's code through `ApiRefusal`, using the shared guidance and falling back to HTTP status for unknown or malformed bodies. Forbidden accounts are not told to sign in again; deleted accounts get the account-deleted action both here and during session refresh.

Review #10496 round 2 (#10478). `applySetupStages` now tracks the files its own earlier stages wrote and passes them to `staleGuard`; `staleSetupTargets(plans, ids, written)` ignores those paths. Before this, an apply of every stage with a custom-provider key stopped halfway: the credentials stage rewrote auth.json, then the provider stage compared auth.json against the scan-time bytes and answered `stale` after credentials were written. A skill directory planned as new is now stale when anything exists at its path (it was read as a file, so the check never fired). `omo setup` passes no guard and is unchanged.

## 2026-10-18 - Onboarding apply refuses stale targets and rides the engine's credential store (#10496)

Review #10496 on the onboarding scan RPC (#10478). `omo.onboarding.apply` now re-reads every requested stage's target files and compares content hashes against what the scan read: any change since the scan answers `{kind:"stale", reason, paths}` with nothing written, a change that lands mid-apply refuses that stage instead of writing the scan-time copy, and a retained scan older than ten minutes answers stale with the expiry reason (`setup-stream.js` gains `staleSetupTargets`, `SetupStaleError` and a `staleGuard` option on `applySetupStages`; `omo setup` passes none of it and is unchanged). Credential additions ride the engine's own store: the shell captures `modelRegistry.authStorage` at `session_start` and writes through `modify` under its lock, so a token refresh that lands mid-apply merges instead of reverting, and an apply with no store refuses instead of an unlocked overwrite (`writeAuth` option). The TUI migration scan now loads lazily - once, only after a claim succeeds, never in `register()` - so sessions that never onboard pay none of its 200 ms. The onboarding skill keeps a hand-read fallback for harnesses the scan does not detect (Claude Code, Codex), the scan-failure `done` event documents its `reason`, a model-choice write failure warns through the apply reply's `notices` instead of the engine's stdout, and the one-implementation test asserts the injected inventory sentence equals the shared scan's output instead of grepping `component.ts`.

## 2026-10-18 - `omo setup` detection becomes a per-source stream (#10478)

`bin/lib/setup-stream.js` turns what `planAll` did into `scanSetup`, an async stream that yields each source (`detect`, `providers`, `credentials`, `assets`, `model-choices`) as soon as it is read and classified, with `{id, kind, state, detail?}` rows that never carry a key. `collectSetupPlans` drains it into the inventory and stage plans, and `applySetupStages` runs the existing writers for the stages a caller accepts, re-planning model choices when the provider stage is declined. `omo setup` consumes the stream and `applySetupStages` for both the one-consent and `--ask-each` paths, so its flags and output are unchanged. The engine's onboarding scan RPC (omo-senpi) imports the same module, which makes it the one implementation of setup detection. Custom providers are read only when the caller asks for them (`omo setup` always does), and the model-choice stage is the only one that loads the offline model catalog, after the other sources have been yielded.

## 2026-10-17 - Standalone `omo setup` reads the model catalog and bundled skills from the binary (#10429)

Thanks to @bluet for the report. In the compiled release binary, `bin/lib/package-paths.js` resolves `packageRoot` inside the binary's virtual filesystem and `resolveSenpi()` finds no installed engine, so `omo setup` printed `could not read the engine's model list (ENOENT ... '/package.json')` and never carried the OpenCode default model or agent/category picks. The same root meant the asset stage read no bundled skills, so a user skill named like a bundled one (for example `ultrawork`) was planned for import into the global skills root, where it would shadow the bundled skill.

`runSetup` now takes `loadModelCatalog` and `pluginRoot`. The npm launcher keeps its defaults; the compiled entry passes `loadCompiledModelCatalog` (the pi-ai provider catalog compiled into the binary, read through senpi's `VIRTUAL_MODULES` table) and the provisioned runtime's `plugin/` directory. `test/compiled-setup-binary.test.ts` builds a real `bun build --compile` executable and runs `setup --dry-run` from a directory outside any `node_modules` tree.

## 2026-10-15 - Setup e2e tests keep the child's temp files inside the fixture (#10163)

`setup-opencode-providers.test.ts` runs the real launcher from a copied app that has no `node_modules`, so Bun auto-installs the engine's dependencies on first import and extracts them under the temp dir. On Windows those extraction directories (`.typebox`, `.openai`, `.client-bedrock-runtime`) outlived the child and tripped the #9766 temp-leak guard in other PRs' Windows shard. The child now gets `TMPDIR`/`TEMP`/`TMP`/`BUN_TMPDIR` inside the fixture root, which teardown removes. The Bun install cache stays the host's: a cache is not a temp leak, and a fresh per-file cache made the first engine-importing case install about 52k files cold (6.1 s instead of 0.14 s on macOS), which would have made the #10210 Windows timeout worse. One case asserts that the child's `os.tmpdir()` is the fixture's tmp dir, another that the child keeps the host's Bun install cache.

## 2026-10-14 - omo setup carries OpenCode's catalog providers, not only custom blocks (#10158)

Thanks to @taxilian for the report on #8485. OpenCode serves every provider in its models.dev catalog as soon as it has a key. `omo setup` only carried omo's builtins and `provider.<id>` blocks, so a key for a catalog provider like `neuralwatt` was dropped as "a provider omo does not serve", and an OpenCode default model on it was not carried either.

`planOpencodeProviders` now reads OpenCode's own catalog cache (`$XDG_CACHE_HOME/opencode/models.json`, or `OPENCODE_MODELS_PATH`). Each non-builtin provider that OpenCode holds an API key for, or that a config block names, is looked up there and becomes a catalog entry (name, `npm`, `api` URL, non-deprecated models with their limits, reasoning and modalities). That entry goes through the same converter as a `provider.<id>` block. Its key is then imported by the provider stage, and the default model is carried like any custom provider's. A config block for a catalog provider extends the catalog entry the way OpenCode does: provider fields are overlaid, and each model is deep-merged, so overriding `limit.context` keeps the catalog's `limit.output`. The catalog's `env` variable stays a key fallback. A catalog provider omo cannot carry is reported once, as a catalog provider with its reason. A block that routes a catalog provider through its own endpoint (a proxy `baseURL`) still takes the catalog's models; a broken cache is only warned about when some provider depends on it. A cache written for a custom `OPENCODE_MODELS_URL` (`models-<hash>.json`) is not read; setup then says the catalog was not found. When the cache is missing, setup names the providers and says to run OpenCode once.

## 2026-10-14 - Doctor names leftover app-server daemons; review follow-ups to the retirement (#10033)

An app-server daemon started by an older version keeps running after an upgrade. It has no `--mode` and is reparented to init, so `omo doctor` reported it as a session orphaned by a signaled launcher. Doctor now recognizes the `app-server` subcommand right after the engine entry (npm `senpi/dist[/bundle]/cli.js` or the binary runtime) and says the command was removed and the daemon should be stopped; it is still listed in the explicit `omo doctor --reap <pid>` line. A prompt that merely mentions app-server keeps the orphaned-session line.

`bin/lib/launcher.js` calls `refuseRetiredCommand` once instead of checking the command name first, and the compile-entry test title now says the refusal happens before the engine is imported rather than before any import, since legacy state migration may run first.

Review follow-up: the retired-daemon line keeps the `WARN stale engine pid <n>` prefix every other stale engine prints, so scripts that grep for it still see these daemons. `BINARY_ENGINE` and `RETIRED_APP_SERVER` now build on one `BINARY_RUNTIME_EXECUTABLE` pattern, so a change to the binary-runtime path layout is made once.

## 2026-10-12 - OmO Native retires the Codex-compatible app-server command (#10033)

`omo app-server` is no longer a launch path. The npm launcher and the compiled entry answer the retired command with a diagnostic and exit 2 instead of forwarding it to the engine with the OmO extension appended, so the old invocation cannot become a prompt. OmO Native keeps its RPC host, daemon, thread, doctor and every one-shot engine command dispatch unchanged (#9572/#9573 remain the dispatch contract).

`bin/lib/launcher.js` and `compile-entry.ts` share the refusal in `bin/lib/retired-command.js`; `compile-args.ts` drops the app-server extension placement and banner special case; `bin/lib/engine-commands.js` and `bin/lib/doctor.js` no longer name the retired mode. Protocol-only launcher/compile tests are removed with the behavior, the parity test routes every other argv constant the installed engine exports and keeps excluding `APP_SERVER_COMMAND_ARGV` (asserting `app-server` is never handed to the engine) until the pinned engine is a Senpi release without it, and shared-behavior fixtures that borrowed the app-server mode (doctor stale-engine classification, `--` delimiter handling) use remaining modes instead. Full removal lands when the pinned engine is the Senpi release that removes the compatibility implementation; this change is source-only and keeps the current pin.

## 2026-10-11 - Eval smoke and daemon waits cover the engine stop budget (#9836)

The eval smoke derives its shutdown wait and outer execution deadline from the pinned Senpi stop budget instead of 30/60-second cutoffs. It accounts for every endpoint's serial stop request and observation wait, and a shutdown failure includes the owning pids and command output. A normal stop still returns as soon as the generations and claims end.

`daemon stop --all --wait --timeout` cannot shorten the engine's own shutdown budget, including `SENPI_RPC_CHILD_STALLED_STOP_MAX_MS` overrides. The existing 600-second default remains for draining work; it already covers the ordinary engine budget. Senpi does not publicly export the budget in 2026.10.10-12, so one shared helper mirrors its formula, and a compatibility test checks the installed engine's actual `STOP_WAIT_BUDGET_MS` for default, raised and invalid environment values.

## 2026-10-11 - The never-replies doctor test pins the whole probe timeout message (#9742 follow-up)

The fake engine in `computer-use-doctor-failures.test.ts` never replies, so the phase in the timeout report is deterministic. The test asserted only the message shape with `/(phase: [^)]+)$/`, which accepted any phase label; it now asserts the exact message ending in `(phase: requests sent, awaiting engine.hello and capabilities)`.

## 2026-10-09 - Settle native logout refresh failures and crash recovery (#9833)

The regenerated auth bundle distinguishes refresh refusals from unconfirmed outcomes. Both clear locally and exit successfully. The unconfirmed-revocation warning is skipped only for `account_deleted` and `reauth_required`, where the service has already revoked the device; `unauthorized`, `invalid_grant` and every unconfirmed outcome warn. Crash recovery never replays a refresh token marked uncertain.

## 2026-10-09 - Recover native sign-in after TLS and opener failures (#9831 follow-up)

The refreshed authentication bundle treats certificate and proven connection failures as retryable, refreshes safe expired credentials before logout revocation, and preserves an accepted callback despite browser-opener failure. Secret-output and chooser/C1-control regression tests cover the native command surface.

## 2026-10-09 - Harden native service sign-in recovery (#9831)

The regenerated authentication bundle retains offline credentials, prevents replay of refresh tokens with unknown outcomes, sanitizes terminal output, backs off device polling on rate limits, and attempts server-side device revocation on logout while always clearing local credentials.

## 2026-10-09 - Route CLI service sign-in before launching the engine (#9829)

The npm launcher and compiled entry now handle `omo login`, `omo logout`, and `omo whoami` as standalone service commands. They share the toolkit's PKCE/device flows and OS-only credential storage. The npm payload includes a generated command bundle, checked against source before shipping; a runtime without Bun.secrets reports the requirement instead of saving credentials to disk.

## 2026-10-04 - Every bun is held to the engine's 1.4 floor; a too-old bun you chose says so at startup (#9563)

The engine needs bun 1.4 (`node:sqlite`, and the `worker_threads` compatibility the JS eval kernel uses), and `BUN_MIN_VERSION` said so, but `bin/lib/bun-runtime.js` applied the floor only to a bun it discovered on an npm install. A `bun add -g` install re-exec'd under its bun with no probe, and the POSIX bun-global shim runs bun directly, where "already on bun" stayed put whatever the version. So on bun 1.3.x, `/computer on` failed with `ResolveMessage: No such built-in module: node:sqlite`, the first of several things that could not work there.

Now every path checks the floor. A bun the user chose (a bun-global install or `OMO_RUNTIME=bun`) that is older stops at startup with `omo: OmO needs Bun >= 1.4.0 (found 1.3.14); run \`bun upgrade\`` instead of silently switching runtimes. Any other install keeps using node when the bun it finds is older. A process already running on an older bun that nobody chose hands off to a real node (bun's own `node` shim does not count), pinned with `OMO_RUNTIME=node` so it cannot bounce back. With no real node, it fails with the same message. Bun 1.4+ is unchanged, apart from one `bun --version` probe on the node-launched path of a bun-global install.

## 2026-10-04 - The provisioned-handoff test's teardown no longer fails the Windows shard (#9556)

`packages/omo-native/test/provisioned-handoff.test.ts` removed its temp root with a bare `rmSync` in `afterAll`. On Windows, a file the just-exited compiled `omo` child still held made it throw `EBUSY`; bun reported that as an unnamed failed test and failed `test (windows-latest, 2/2)` on unrelated PRs. The teardown now uses the shared `test-support/remove-tree.ts` `removeTree`, which retries a transient `EBUSY`/`EPERM` within a bounded budget and still throws a persistent one.

## 2026-10-04 - Every one-shot engine command reaches the engine, so `omo models discover` works (#9572)

The engine dispatches its one-shot commands on `argv[0]`, but the launcher handed only a fixed list straight through (`install, remove, list, config, auth, app-server, host`, plus `update`) and put `--extension <plugin>` in front of everything else. So `omo models discover <provider>` started an interactive session instead of discovering models, and `omo schedule ...` and the `uninstall` alias of `remove` did the same.

`bin/lib/engine-commands.js` (`isEngineCommand`) now names every command the engine dispatches before a session starts, including `models discover`, `schedule` and `uninstall`. The npm launcher and the compiled entry (`compile-args.ts`) both hand those over unchanged. `app-server` keeps its plugin after its arguments, and a prompt that merely starts with `models` is still a chat launch with the plugin. `test/engine-commands.test.ts` walks the installed engine's own dispatch (`cli/deferred-commands`, the package verbs, auth, `models discover`), so a command the engine adds fails until the launcher routes it.

## 2026-10-02 - Gate each platform publish on that platform's release-binary smoke (#9385)

In `.github/workflows/publish-platform.yml` the build leg uploaded the npm payload artifact (`binary-<platform>`)
before `Smoke test release binary` ran, so a failed smoke skipped only the release-binary upload while the payload was
already uploaded and the publish leg published it. The payload compress + upload now run after the release-binary
smokes: a failed smoke leaves that platform without a payload, so only its publish leg fails (loudly, at the artifact
download) and every other leg still publishes. `publish` also needs `smoke-linux-arm64`, and the arm64 publish legs
refuse to publish unless that smoke succeeded; `smoke-linux-arm64` no longer requires the aggregate build to succeed,
so an unrelated failed leg cannot block the arm64 publishes. Both publish decisions are expression-free shell steps (inputs
via env), and `script/publish-platform-smoke-gate.test.ts` runs those exact step bodies: an empty download dir fails with
the reason, a present payload passes, and the arm64 gate refuses on a failed or skipped smoke for arm64 legs only.

## 2026-10-01 - A `bun add -g` update leaves an `omo` that starts without node (#9293)

`bun add -g omo-ai` links `<bun root>/bin/omo` (and `install/global/node_modules/.bin/omo`) back to `bin/omo.js`,
whose `#!/usr/bin/env node` cannot start where node is not on PATH: a launchd job, cron, a bun-only machine, or node
only through nvm. The bun launcher shim that avoids node was only written back by a launch under node, so on such a
machine `omo` failed with `env: node: No such file or directory` (exit 127) after every update and could not repair
itself. `ensureBunBinShim` (`bin/lib/bun-bin-shim.js`) no longer skips when it runs on bun, and postinstall
(`bin/senpi-patch.mjs`) calls it first, before the engine preparation. Bun links the bin and then runs a trusted
postinstall, on bun itself when node is missing, so the shim is back before anything launches `omo`. A launch on bun
(`bun .../bin/omo.js`, the shim itself) also repairs a stock link it finds, at the cost of the same lstat and small
read a node launch already pays. Outside a POSIX bun-global install the call is the same no-op as at launch. A blocked
(untrusted) postinstall still leaves the stock link until the next launch under node or bun.

## 2026-10-01 - `omo thread` and `omo daemon` close out the gateway review round 3 nits (#9222)

- `bin/lib/thread.js`: an SDK that cannot be imported is `internal_error` (exit 5), printed as one JSON error with
  `--json` instead of an uncaught import failure with empty stdout; a `dispose()` that rejects after the command is
  logged on stderr and changes neither the printed result nor the exit code.
- `bin/lib/daemon-adopt.js`: the queued messages `--interrupt` took out and the relaunch replays as argv are also
  printed on stderr before the relaunch, as the refusal path already printed them, so a launch that fails after the
  release does not lose them.
- `bin/lib/daemon.js`: `omo daemon attach` still exits 2 as an unknown subcommand with nothing on stdout, and its
  stderr now names `omo daemon adopt <session>`, which replaced it; a `dispose()` that rejects after `adopt` is logged
  instead of replacing the adopt outcome. `compile-entry.ts` drops the dead `{ args, env }` attach launch branch.
## 2026-09-30 - host status and thread list share strict unknown-activity semantics (#9222 gate round 2)

Malformed, partial and over-cap final session records now remain `null` through both `last_activity_at` and degraded
`updated_at`. The public thread list applies the documented known-newest/null-last/id-ascending order after live and
resumable rows are combined.

## 2026-09-30 - `omo host status --all` never labels older activity as newest (#9222 gate G1)

`last_activity_at` now follows the thread SDK's truthful bounded result: the final complete session entry's timestamp,
or `null` when that entry is partial, malformed or too large for the 256 KiB final-line cap. The 160 KiB regression
is covered through the real host-status enrichment path.

## 2026-09-30 - `omo thread` author and mode flags; `omo host status --all` stamps terminal rows with `last_activity_at` (#9143, review of #9222)

`thread.js`: `send --binding` accepts `--mode auto|follow_up` (the SDK caps it by the binding's inbound mode) and
`--author-id`/`--author-name`/`--author-user-id`. `answer` accepts the same author flags. Author flags without
`--binding`, or without both `--author-id` and `--author-name`, and `--mode steer` or `--expected-turn` with
`--binding`, are usage errors (exit 2). The usage text and the `docs/reference/omo-thread.md` synopsis list the same
flags. New `host-status.js`: `omo host status --all` (npm launcher and compiled entry) runs the engine's inventory,
passes every row and the exit code through, and adds `last_activity_at` to each `tui` row. That is
`readSessionFacts(owner.session.path).updated_at` from the plugin's thread SDK, else `null`. The compiled entry reaches
the engine by re-running itself, so it marks that call with `OMO_HOST_STATUS_RAW=1`, which skips the enrichment.
Tests: `test/host-status.test.ts` and new cases in `test/thread.test.ts`.

## 2026-09-30 - `omo daemon attach` is removed with the engine's shared-host join (#9143)

senpi 2026.9.29-4 removed the interactive shared-host join, so the environment `omo daemon attach` printed (`OMO_ENABLE_SHARED_HOST=1` plus `OMO_RPC_SOCKET`) and its `attach <launch args>` passthrough no longer put a terminal on a host. `attach` is gone from `daemon.js` (subcommand set, usage, engine mapping, `attachEnv`), from `daemon-args.js` (`attachLaunchArgs` and the flag sets only it read) and from the launcher's passthrough branch; `omo daemon attach` now exits 2 with the unknown-subcommand usage on stderr, prints nothing on stdout and never calls the engine. `omo daemon run` still ensures the operator daemon on `rpc.sock`, and `status`, `stop`, `handoff`, `gc` and `rollback-prepare` are unchanged. `docs/reference/omo-daemon.md` and the package AGENTS.md drop the attach rows, and the dependency-audit sandbox stops setting the two shared-host variables. `test/daemon.test.ts` replaces the four attach cases with one that pins the usage exit, the empty stdout and the untouched engine.

## 2026-09-30 - Eval release smoke covers every executable target (#9291, follow-up to #9250)

### What changed

The packaged-binary RPC smoke now verifies JavaScript and Python arithmetic, cell listing,
and exactly one real file read through the before/after tool hooks. Its fixture contains a
random marker; execution runs while the source checkout is renamed, then shuts down the
isolated task hosts and checks for surviving processes and sockets. The release workflow
executes it on nine native targets, provisioning Python, Node and process tools inside each
of the three Alpine musl legs. Seven legs smoke before upload; the linux-arm64 and
linux-arm64-musl smokes run after build in parallel with the npm platform publish and fail
the reusable workflow result. Cross-compiled Darwin x64 and Windows arm64 retain digest/manifest
coverage. Twelve platform manifests are compared against the derived codemode sidecar set.
Every wasm in the runtime closure also has a required file entry. The build-only
`OMO_SIDECAR_EXCLUDE` fixture permits a missing-package RED smoke without a dependency list.

### Why

#9250 restored eval registration but tested only one JavaScript cell on Darwin arm64.
It could not detect a broken Python bridge, host tool pipeline, missing target assets,
or a release leg bypassing the smoke.

### Why an extension could not handle it

These checks exercise the compiled payload inside the release workflow. An extension
cannot repair an asset absent from that payload or enforce a gate on another release leg.

### Expected merge conflict zones

The engine-sidecar resolver, binary staging fixture, and release smoke workflow.

## 2026-09-30 - The compiled binary hands a downloaded Claude Code to the engine at startup (#9276)

`compile-entry.ts` calls `applyCachedClaudeCode` (omo-senpi `claude-code/index.ts`) right after
`remapSenpiEnvironment`, so a Claude Code downloaded in an earlier session reaches the engine through
`CLAUDE_CODE_EXECUTABLE` before its startup availability probe, every turn's auth check, and task children. An explicit
`CLAUDE_CODE_EXECUTABLE` or `claude` on PATH still wins, and nothing happens before the first download.

## 2026-09-30 - The standalone binary downloads Claude Code on the first anthropic-subscription turn (#9262)

A release binary embeds no Claude Code executable, because the platform package's `claude` alone (226 MB on
darwin-arm64) exceeds the 150 MB binary budget. With no `claude` on PATH, every anthropic-subscription turn failed with
`Claude Code executable not found`, while an npm install gets it from the SDK's optional platform package. The build now
stages `claude-code-pin.json` (`script/claude-code-pin.ts`): the platform package the engine's claude-agent-sdk pins,
and its sha512 integrity from `bun.lock`. The new omo-senpi `claude-code` component reads that pin beside the
provisioned runtime. On the first turn whose model is anthropic-subscription, it downloads that exact tarball
(`acquire.ts`), checks the integrity, extracts only the executable into
`<runtime>/claude-code/<package>/<version>/` with an atomic rename, and hands it to the engine through
`CLAUDE_CODE_EXECUTABLE` before the turn starts. A notice is shown while it downloads. With no network, the error names
the alternatives. An explicit `CLAUDE_CODE_EXECUTABLE` or `claude` on PATH wins and nothing is downloaded. An npm
install has no pin, so the component does nothing there. `omo doctor` on the binary reports the executable
(`claude-code-doctor.ts`): present, on PATH, overridden, or not downloaded yet.

## 2026-09-30 - The standalone binary reports and reaps its own stale engines (#9252 follow-up)

`omo doctor --reap <pid>` on the standalone binary printed the regular report and reaped nothing, because the compiled
doctor never read its arguments. The stale-engine report could not see a binary engine either: `ENGINE_MARKERS` in
`bin/lib/doctor.js` match only the npm engine paths, and a binary engine runs as
`~/.omo/binary-runtime/<version>/omo`. `isEngine` now also accepts that executable when it runs a session: a bare
launch or engine flags. The same executable serving omo's own commands (`doctor`, `setup`, `daemon`, `host`, ...),
its internal hosts (`--internal-*`) or a bundled script (the LSP daemon) is never an engine, and `--mode` keeps it
managed. `runCompiledDoctor` takes the doctor arguments and routes `--reap` to `reapStaleEngines`, with the npm
refusals unchanged, and prints `staleEngineReport`.

## 2026-09-30 - standalone binaries stage codemode's external runtime closure and smoke eval (#9248)

### What changed

The release-binary sidecar resolver now reads codemode's own dependency manifest, excludes direct
dependencies already supplied by the senpi engine host, and recursively stages every remaining runtime
dependency under codemode's package-local `node_modules`. The platform release workflow runs a freshly
built Darwin arm64 binary through an isolated local-provider RPC smoke that requires `eval` to register
and return `42`. Every Darwin, Linux and Windows target manifest is checked for the same closure.

### Why

OmO 5.1.3 and 5.1.4 copied the codemode package without `@babel/parser`, so codemode failed during
extension loading and both JavaScript and Python eval disappeared from every standalone binary.

### Why an extension could not handle it

The extension cannot register when its own import graph is incomplete. The dependency closure must be
present in the compiled binary's provisioned runtime before extension loading begins.

### Expected merge conflict zones

`script/engine-sidecar-sources.ts`, the platform release smoke steps, and sidecar manifest tests.

## 2026-09-30 - The Windows release exe runs from its download folder instead of dying on the pi-pty package version (#7485)

A raw `omo-windows-*.exe` launched from an empty folder provisioned `~/.omo/binary-runtime/<version>/` and then
ran the engine in-process, because `shouldReexecAfterProvisioning()` was false on win32 since #7447. `process.execPath`
stayed in the download folder, so every engine lookup beside it failed: the pi-pty loader's `package.json` first, then
the built-in themes and native prebuilds. `OMO_PACKAGE_DIR` (#7487's superseding fix) covers only the lookups that
read it. The new `provisioned-handoff.ts` makes every platform hand a launch off to the provisioned executable when it
is not already that executable: POSIX keeps `execve`, Windows runs it through `runChild` and passes its exit code
through. The child is told it is the provisioned runtime through `OMO_PROVISIONED_HANDOFF` (the path the parent
spawned), so it never provisions or re-execs again even if its own executable identity is misreported, the loop that
made #7445/#7447 turn the handoff off; the marker is removed before the engine starts. While the child runs, the
Windows parent holds `SIGINT` so Ctrl+C does not return the prompt before the child exits. `compile-entry.ts` only
calls `planProvisionedLaunch` and `handOffToProvisionedRuntime`. `test/provisioned-handoff.test.ts` compiles a fixture
that runs the same launch sequence and reads `package.json` beside `process.execPath` like the pi-pty loader, copies it
into an empty download folder with an isolated home, and runs it three times (first launch, already provisioned, the
provisioned exe directly); on the Windows CI shard it failed before this change and passes after it.

## 2026-09-30 - The standalone binary runs the same omo setup import and omo doctor sections as the npm launcher (#9252)

The compiled entry (`compile-entry.ts`) answered `omo setup` with the inventory table only (`printSetupReport`), while
`bin/omo.js` runs `runSetup`: summary, consent and the import. Its hand-kept `runCompiledDoctor` never received the
`Update:` line, the computer-use section (#8939) or the task-category coverage section (#8858). `setup` now dispatches
to `runSetup`. The doctor moved to `compiled-doctor.ts` and prints those three sections plus the settings and memory-identity lines
(`warningsForSettings`, `transientMemoryReport`, now exported from `bin/lib/doctor.js`); a computer-use `FAIL` sets
exit code 1, as on npm. The helpers behind the new lines load their runtime from the npm layout, which the binary does
not have, and they fail open, so wiring them in alone would print nothing. `compiled-diagnostic-runtime.ts` gives them
the provisioned `plugin/runtime/category-coverage/index.js` and the engine modules compiled into the binary (relative
literal imports so bun traces them). `computer-use-doctor.js` accepts `packageRoot` and `version`, and
`setup-import.js` forwards `loadCoverageEngine`. `setup-credentials.js` and `setup-opencode-providers.js` import
`provider-map.json` statically instead of reading it beside the module URL, which the binary cannot serve.
Supersedes #7489, which re-dispatched `setup` on a base whose `setup-import.js` has since been rewritten.

## 2026-09-29 - A umask 002 install no longer breaks every process child and team; a refused launch spec names itself (#9208)

npm and bun extract `plugin/daemon-launch-spec.json` with the installing user's umask, so under `umask 002` (the Ubuntu
default for users with a private group) it lands 0664. The task host refuses a group- or world-writable spec
(`launch_spec_insecure`, unchanged), so every process-mode child and every `team_create` failed. New
`bin/lib/launch-spec-mode.js` `normalizeLaunchSpecMode` removes only the group and world write bits, only from a regular
file owned by the current user, using `lstat` so a symlink is never followed: a link or a file owned by another user is
left as it is, and the host still refuses it. `engine-prepare.js` `preparePluginLaunchSpec` runs it fail-open (a failed
chmod warns with `chmod 644 <path>` and never blocks the launch), and the launcher calls it on every launch through
`preparedSenpi()` and before `omo doctor`, not behind the engine stamp, because reinstalling omo-ai rewrites the plugin
while the engine keeps its stamp. postinstall (`senpi-patch.mjs`) runs it too, for installs whose scripts run. On
Windows it does nothing: the host does not check modes there. The compiled binary needs no normalization, since its
runtime extraction already sets each file to the mode recorded in its manifest (0644 for the spec).
`launchSpecDoctorLines` applies the host's own rule (following symlinks, as the reader does) and `omo doctor`, npm and
compiled, prints `FAIL launch spec: launch_spec_insecure: <path> ...` with `chmod 644 <path>` (or the ownership fix)
and exits 1 when the spec would still be refused.

## 2026-09-29 - `omo update --help` prints usage and an unknown flag is a usage error instead of an update (#9207)

`isSelfUpdate()` routes `update` to the launcher whenever every argument after it is a flag or a self/senpi/omo target,
and `runSelfUpdate()` only knew `--dry-run` and `--print`, so `omo update --help`, `-h` or a mistyped flag such as
`--forse` ran the package-manager install. The routing and a new `updateUsageAnswer()` now live in
`bin/lib/update-args.js`, shared by `launcher.js`, `self-update.js`, `compile-entry.ts` and `compiled-update.ts`.
`--help` / `-h` print the `omo update` usage and exit 0; any other flag besides `--dry-run`, `--print` and the documented
`--self` exits 2 with `omo update: unknown option <flag>` on stderr. Both answers come before the registry lookup, so
nothing is fetched or installed. The compiled binary answers the same way before its GitHub release lookup; that path
only ever prints the replace command, and its `--dry-run` / `--print` output is unchanged. Plain `omo update`,
`--dry-run`, `--print`, `--self` and the self/senpi/omo targets behave as before, and `update --extensions` /
`update --models` still go to the engine. `test/self-update-usage.test.ts` and `test/compiled-update-usage.test.ts`
cover both paths with installer and release-lookup spies; on dev 16 of their 33 cases failed, all of them the help and
unknown-flag cases.

## 2026-09-29 - `omo update` installs the exact published version and fails when the install did not move (#9198)

On a Bun-global install, `omo update` could exit 0 with the old version still installed: `updateTarget()` spawned the
unpinned `bun add -g omo-ai` (or `omo-ai@beta`), and `runSelfUpdate()` counted any manager exit 0 as success, so
`omo 5.1.1 -> 5.1.1` read as an update. `runSelfUpdate()` now reads the running version's channel dist-tag (`latest` or
`beta`) through the same registry lookup `omo doctor` uses for `Latest`, which moved from `doctor.js` into
`bin/lib/npm-dist-tags.js`, and `updateTarget()` takes that version and installs the exact spec for every layout it
handles: `bun add -g omo-ai@<version>` for Bun global and legacy Bun home-root installs, `npm i -g omo-ai@<version>` for
npm. Already on that version, `omo update` says `omo <version> is up to date` and installs nothing. After a manager exit
0 it re-reads the installed version; if it is not the target it prints `omo is still <version>; <target> is published`
with the exact retry command and exits 1. `--dry-run` and `--print` show the pinned command. When the registry cannot be
reached it says it could not confirm the version and runs the unpinned channel spec as before. The `INFO Update:` line
of `omo doctor` and the engine's update hint keep the unpinned channel spec.

## 2026-09-29 - The launch banner and routine launch notices print without Bun's error color (#8442)

`bin/lib/launcher.js` writes the interactive version banner, the `sibling credentials detected` hint and the `carried forward settings from the legacy ~/.omo layout` notice with `process.stderr.write` instead of `console.error`, and `compile-entry.ts` does the same for `compiledBannerLines`. Under Bun, `console.error` wraps every line in ANSI red on a color terminal, so a healthy start looked like a failure. The lines stay on stderr with the same text; real error lines (`could not adopt legacy state`, the `ulw-loop` refusal) keep `console.error`. Measured on a PTY with `FORCE_COLOR=1` and the pinned engine: dev printed `\e[0m\e[31momo (omo-ai 5.1.2)\e[0m`, this change prints `omo (omo-ai 5.1.2)`, and the color-stripped `omo --help` output is byte-identical (228 lines, exit 0). `test/launcher-banner-color.test.ts` fails on dev and passes here. Contributed by @cynkai.

## 2026-09-29 - `omo daemon` reads its settings through the omo config loader (#9192)

`bin/lib/daemon-config.js` resolves `task.host_engine_policy` and `task.host_idle_exit_ms` (the only two keys `omo daemon`
reads) through omo-config-core's `loadOmoConfig` (JSONC, `~/.omo/omo.jsonc` or `~/.omo/omo.json` plus project `.omo`
layers, the same view and precedence the extension's task runner reads), reached from the plain-JS launcher through the new
staged `plugin/runtime/task-config/index.js` bundle (`task-config-entry.ts`, built by `script/build-omo-native.ts` and
required by the payload gate). A value set in the documented file is no longer ignored. `<agentDir>/omo.json` is the
deprecated fallback per key: it supplies a key only when no config layer sets it, and then `omo doctor` prints one
`WARN task.<key>: read from deprecated <path>; ...` line. The advice never changes behavior when followed: a legacy
`"never"` policy is told to pass `--no-upgrade` (the config key accepts only `upgrade|fallback`), every other value to move
to `~/.omo/omo.jsonc`. `--no-upgrade` still wins. A payload without the runtime reads only the legacy file, as before.

## 2026-09-29 - `omo doctor` names the active config dir and flags edits left in ~/.pi/agent (#9173)

`bin/lib/doctor-pi-config.js` adds two kinds of lines to both doctor paths (`bin/lib/doctor.js` and the compiled
`compile-entry.ts`): `INFO config dir: <agent dir>` always, and one `WARN You edited ~/.pi/agent/<file> after omo moved
to <agent dir>; omo reads <agent dir>/<file>. Copy your change there (or run: omo config import-pi <file>).` for each of
`auth.json`, `keybindings.json`, `models.json`, `settings.json` changed in `~/.pi/agent` after the engine copied it and
different from the agent dir's copy. The rule mirrors the engine's startup notice (senpi `src/legacy-pi-edits.ts`): it
reads the `legacyPiAgentDir.copiedAt` the engine records in `migrations-state.json` and, for installs copied before that
record existed, falls back to the agent copy's preserved mtime. Unlike the engine notice, doctor reports every such edit
on every run. `~/.pi/agent` is only read.

## 2026-09-29 - AGENTS: `omo daemon` lists `adopt`, not `attach`

The `omo daemon` row names `run|adopt|status|stop|handoff|gc|rollback-prepare`; `run` alone ensures the operator endpoint, and the note that attach stays spawn-based is gone with the subcommand (removed by the senpi adoption; `adopt` moves a host session into a terminal instead). Docs only; no code changed.

## 2026-09-29 - `omo thread` CLI, `omo daemon adopt`, and terminal rows in `omo daemon status`

- `bin/lib/thread.js` (+ `thread-args.js`, `thread-output.js`): `omo thread list|send|read|bind|unbind|rebind|bindings|report|answer|outbox|ack [--json]`
  over the plugin's thread SDK (`plugin/runtime/thread-sdk/sdk.js`) as `cli:<uid>`, wired in `launcher.js` and
  `compile-entry.ts`. Exit codes: 0 ok, 1 refused as data, 2 usage, 3 `host_unavailable`, 4 win32 or no `node:sqlite`
  (probed lazily), 5 `internal_error`. `--json` shapes and the connector loop: `docs/reference/omo-thread.md`.
- `bin/lib/daemon-adopt.js`: `omo daemon adopt <session> [--interrupt] [--force] [--json]` releases a host session
  (senpi `release_session`, reason `takeover`) and resumes it in this terminal with `--session <path>` in the
  session's directory; user input an `--interrupt` took out becomes the first prompts, or is printed when the
  release is refused. Refusals exit 4 (`turn_active`, `attached`, ..., already a terminal session), a session no
  host serves exits 3, `release_failed` twice exits 5 (`release_failed` then `unknown_session` counts as released).
- `daemon-status.js`: `endpoint_kind: "tui"` rows print `tui <name> pid <n> cwd <path>` (an unresponsive one with its
  reason) and count in `aggregate.terminals`, not as live hosts. `daemon-operations.js`: handoff, `stop --all` and its
  `--wait` never act on a terminal endpoint; handoff lists them as skipped.
- Tests: `thread.test.ts`, `daemon-adopt.test.ts`, `daemon-operations.test.ts` (mixed host/live tui/dead tui fixture),
  `sqlite-import-discipline.test.ts` covers `thread.js`.
- `compile-args.ts` (moved out of `compile-entry.ts`): `buildSenpiArgs`, the banner gate and `isInternalSupervisorLaunch`
  read only the options before `--`. A queued message replayed by adopt that reads `--no-extensions` no longer starts
  the compiled binary's adopted session without the plugin. Blank queued messages are not replayed.
- `omo thread`: `--mode` outside `auto|steer|follow_up`, `--direction` outside `in|out|both` (a typo used to bind both
  directions) and an empty `send` text exit 2; with `--json`, usage, win32 and no-`node:sqlite` failures print the
  error JSON on stdout. Adopt no longer tells a user who passed `--interrupt` to pass it.
- Tests: `compile-entry-adopt.test.ts` (the compiled adopt branch: argv, cwd, flag-shaped messages) and
  `launcher-adopt.test.ts` (the real `bin/omo.js` adopt launch: plugin, `--session`, cwd).
- Behavior change for every compiled launch: a flag after `--` is no longer read as a launch option. `--no-extensions`,
  `-p`, `--print`, `--mode` and `--internal-rpc-host-supervisor` after `--` are message text (as senpi's own parser
  reads them), so they no longer drop the plugin, silence the banner or take the supervisor route; `app-server` included.
- `omo thread report <s> completion` reaches a running session: the SDK wakes the session after arming, instead of the
  arm waiting for the session's next start.

## 2026-09-28 - The compiled binary enters a shard supervisor without the engine CLI graph

`compile-entry.ts` routes an `--internal-rpc-host-supervisor` launch through `supervisor-fast-path.ts`, which applies
the engine CLI's pre-`main()` process setup (deleted-cwd guard, process title, agent markers, silenced warnings) and
imports the engine's own `modes/rpc/supervisor-route.js` instead of `dist/cli.js`. The supervisor of every task shard
and Desktop thread host therefore no longer evaluates the engine's `main.js` graph. An argv the engine declines falls
through to the full CLI as before. Measured on the compiled binary (1 parent x 4 children): supervisor physical
footprint 70.7 -> 49.4 MB, RSS 123.3 -> 102.9 MB; children, host and topology unchanged.

## 2026-09-28 - `omo daemon run --foreground` exits 2; `--persistent` is accepted and ignored

`bin/lib/daemon.js`: `--foreground` on any `omo daemon` subcommand exits 2 with "the engine host always
detaches", before the engine is called. `--persistent` is still accepted but no longer passed to the engine; the
launch spec's `coldStart` tunable decides. `docs/reference/omo-daemon.md` documents both, lists the exit-3 cases of
`stop --all`, `handoff` and `rollback-prepare`, and carries the rollback runbook built on `stop --drain --all --wait`
and `rollback-prepare`.

## 2026-09-28 - Native daemon commands cover every session host

`omo daemon status` and `omo doctor` now enumerate the operator daemon, task
shards, Desktop thread hosts, and other discovered endpoints in one read-only
engine sweep. Text output joins shard owner sidecars, reports concurrent
generations, memory, descriptors and crash counts, and ends with a machine
aggregate; JSON preserves the engine rows and adds owner and aggregate fields.

`omo daemon gc` reaps only endpoint state the engine proves dead, `handoff` walks
every live endpoint through the engine's upgrade gate, and `stop --all` applies
the existing refusal and drain rules per endpoint. `stop --drain --all --wait`
waits for both generation pids and live session-path claims before authorizing a
downgrade. `rollback-prepare` discovers every durable task store, refuses partial
coverage or a live endpoint, and migrates retained host-session records back to
`rpc.sock` through the locked task-store mutation path.

The focused Native and senpi-task suites cover endpoint rendering and JSON
preservation, gc sidecar ownership, upgrade/refusal fan-out, drain completion and
timeout, rollback preflight and record events, plus shard naming parity with the
adopted engine.

## 2026-09-28 - omo app-server loads the OmO plugin (#9117)

### What changed

- `bin/lib/launcher.js`: `omo app-server ...` (server and every `daemon` verb) appends `--extension <package>/plugin` after the subcommand instead of passing through bare. The engine's app-server reads `--extension` only there (senpi #2313); a leading flag never reaches its dispatch. `--no-extensions` still leaves the list to the caller.
- `compile-entry.ts` `buildSenpiArgs`: the same placement for the compiled binary.

### Tests

`test/launcher.test.ts` asserts the server and `daemon start` argv end with the plugin extension and that `--no-extensions` passes through; `app-server` left the early-command passthrough table. `test/compile-entry.test.ts` covers the compiled path.

## 2026-09-28 - The doctor recognizes a Bun-installed omo on Windows (#8909)

### What changed

- `bin/lib/doctor-migration.js`: Bun's Windows global bin is a copied `omo.exe` plus an `omo.bunx` sidecar. The owner resolver now reads that sidecar (UTF-16LE, target up to `"` + NUL) and resolves the target against the bin dir's parent, the way Bun's shim does (`install\global\node_modules\omo-ai\bin\omo.js` from `~/.bun`, `..\node_modules\...` for a home-root install). Ownership still requires that file to exist inside an installed package, so the omo.exe is `native` and the "another omo precedes omo-ai on PATH" warning no longer fires for omo-ai's own launcher.
- `bin/lib/package-paths.js` `updateTarget()`: a legacy Bun home-root install (`<home>/node_modules/omo-ai` next to `<home>/bun.lock` or `bun.lockb`) is updated with `bun add -g` under the user's own Bun configuration. The default `install/global` layout keeps its `BUN_INSTALL` overlay; every other layout still gets the npm command.
- The native installer's PATH check (`packages/omo-opencode/src/cli/install-native/legacy-omo-bin.ts`) reads the same sidecar, so `install --platform=native` on Windows verifies the Bun-installed omo instead of reporting that no omo-ai command exists.

### Tests

`test/doctor-migration.test.ts` writes the sidecar bytes a real `bun add -g omo-ai` produced on a windows-latest runner (default layout behind a legacy `omo.cmd`, and a home-root install reached through `..\node_modules`) and covers the home-root update target with and without a Bun lockfile. `legacy-omo-bin.test.ts` covers the installer scan over the same bytes.

## 2026-09-27 - Native doctor reports computer-use readiness (#8939)

### What changed

- `computer-use-doctor-runtime.ts` is bundled into the existing Native doctor runtime. It loads the effective `[native]` computer config, honors `computer.engine_path`, otherwise follows the desktop locator and versioned release acquisition path, and preserves `native-unavailable`, `quarantined`, and ABI/handshake diagnostics with every attempted path.
- The probe starts the engine under a five-second bound and sends only `engine.hello` and `capabilities`. It never sends `session.open`, so it does not create a desktop session, arm input, or trigger an OS permission request.
- `bin/lib/computer-use-doctor.js` renders enabled/supported state, engine path plus version/ABI/protocol, backend and capture/input/accessibility permissions, display count and lock state, and stop-path availability as `INFO` / `PASS` / `WARN` / `FAIL` lines. `launcher.js` computes those lines alongside task-category coverage and `doctor.js` includes them in its existing exit status.

### Tests

`test/computer-use-doctor.test.ts` covers the healthy output, degraded permission/display/stop-path warnings, quarantined paths, disabled config, explicit engine-path precedence, and the exact prompt-free request sequence (`engine.hello`, `capabilities`, no `session.open`).

## 2026-09-24 - omo doctor and omo setup report task-category coverage (#8858)

### What changed

- `bin/lib/category-coverage.js` (new): `engineAvailableModels` builds the pinned engine's `ModelRuntime` the way the engine's `auth-check --no-refresh` does (`ReadOnlyAuthStorage`, `InMemoryCodingAgentModelsStore`, `allowModelNetwork: false`) and returns `getAvailable()`; `anthropic-subscription` (an extension provider, not in the catalog) is registered on that runtime from the engine's own builtin extension, so the extension's availability check decides it as in a session (stored accounts, `CLAUDE_CODE_OAUTH_TOKEN*` env tokens, an opted-in ambient login; settings read from the inspected agent dir). A setup plan passes its post-import `auth.json` entries (in-memory `AuthStorage.inMemory`) and `models.json` document (a 0600 file in a temp dir removed right after). `categoryCoverage` classifies through the bundled runtime; `doctorCoverageLines` / `setupCoverage` are fail-open (no lines / `undefined`) and import the runtime before the engine so a payload without it costs nothing.
- `category-coverage-entry.ts` (new): the bundled runtime. It loads omo.json the way the extension does (`loadOmoConfig`, harness `senpi`), counts setup's pending category pins as user-configured, and calls `resolveCategoryCoverage`.
- `script/build-omo-native.ts`: bundles that entry into `plugin/runtime/category-coverage/index.js` (node target, ESM, node builtins only) and requires it in the payload completeness check (`NATIVE_REQUIRED_ARTIFACTS`; the omo-senpi install list is unchanged).
- `bin/lib/launcher.js` computes the doctor lines (not for `--reap`) and passes them to `runDoctor`, which stays synchronous and prints them after the daemon line. `bin/lib/setup-import.js` computes the plan's coverage before the summary; `bin/lib/setup-summary.js` renders it as a `categories` row after the found rows.

### Tests

`test/category-coverage.test.ts` (new): the real engine and the real entry over a zai-only and an anthropic-only agent dir (1 and 7 usable, agent dir untouched), an env-token-only and a non-login `anthropic-subscription` entry, `runDoctor` printing the launcher's lines and `runSetup --dry-run` carrying the `categories` row, a setup plan whose imported key, custom provider and category pin all count, fail-open for doctor and setup (no `categories` row), and the line/row shape. `test/payload.test.ts` requires the new artifact.

## 2026-09-24 - omo setup prints one migration summary and asks one consent for the whole plan (#8851)

### What changed

Every setup stage is now a pure plan builder plus a separate writer, so all plans exist before anything is asked or written:

- `bin/lib/setup-credentials.js` (new; the credential stage moved out of `setup-import.js` unchanged): `planCredentials` / `applyCredentials`, plus `credentialPlanLines` (`planned-add`, `skipped-*`), `credentialCounts` (`imported: N`, `skipped-*: N`) and `credentialQuestion`.
- `bin/lib/setup-assets-import.js`: `planAssets` / `applyAssets` replace `importOpencodeAssets`; the malformed-`mcp.json` warning becomes a plan notice. `setup-opencode-assets.js` `planOpencodeAssets` also returns `refusedServers` and `skippedSkills` (`{ name, reason }`) next to the notices it already pushed.
- `bin/lib/setup-providers-import.js`: `planProviders` / `applyProviders` replace `importOpencodeProviders`. `applyProviders` re-reads `auth.json` before adding keys, since the credential stage of the same run may have just written it (its ids are builtin, these are custom, so the plan-time classification still holds). `setup-opencode-providers.js` also returns the declared ids it did not carry (`skipped`).
- `bin/lib/setup-model-choices-import.js`: `planModelChoices` / `applyModelChoices` replace `importModelChoices`. The plan always validates against the providers the provider stage will add in this run (previously only a dry run did; a real run re-read models.json after the write, which holds the same providers). Dropped choices and blocked targets become plan notices with the same `model choice not carried: ...` / `WARN senpi: ...` text; the per-item `model choice <label>: ...` preview lines are gone.
- `bin/lib/setup-guidance.js`: `credentialGuidance` returns structured OAuth logins (`login` / `signed-in` / `unsupported`, with the `/login` target) and unmapped ids instead of formatted text.
- `bin/lib/setup-summary.js` (new): `formatSetupSummary` renders the inventory plus every plan (installed harnesses only; the notes of every stage de-duplicated, plus the detect notices of omo's own store) and holds `TELEMETRY_NOTICE`, copied word for word from omo-opencode `cli-installer.ts` / `tui-installer.ts`.
- `bin/lib/setup-models.js`: only the guide line and the placeholder template remain; the template prints only when no class has anything to report.
- `bin/lib/setup-import.js`: `runSetup` plans everything, prints the summary and the telemetry line once, then: `--dry-run` prints the `planned-*` lines and returns; nothing pending prints `Nothing new to import.` and the counts; otherwise one `[Y/n]` consent (Enter accepts) or, with `--ask-each`, the old per-stage `[y/N]` questions. A declined provider stage under `--ask-each` re-plans the model choices against the real models.json and prints the notices that changed. After the writes, one counts block for the stages that ran.

`setup-report.js` (`formatSetupReport`) is unchanged: the launcher and the compiled entry still print it.

### Tests

`test/setup-summary.test.ts` (new): a PTY run pressing Enter imports every class behind one `[Y/n]` with no `[y/N]`, telemetry printed once, no uninstalled-harness names and no template; `--dry-run --yes` writes nothing and asks nothing; a non-interactive run refuses once and `--ask-each` refuses per class; a second run has nothing to consent to and changes no file. Layout-only updates elsewhere: the PTY marker is `[Y/n]`; asserts on `planned-*` lines in non-dry runs moved to the counters (`providers-imported: acme`, `providers-skipped-existing: 2`, `skills-skipped-bundled: 1`, `model-choices-carried: none`); the cache test asserts live provider ids and no `senpi | no` row; the guidance test asserts the structured result; the empty-plan shape includes `refusedServers` / `skippedSkills`.

## 2026-09-24 - omo setup carries OpenCode model choices into settings.json and the [native] block (#8846)

### What changed

`bin/lib/setup-opencode-models.js` (new, read-only) reads opencode's `model`, `small_model` and `agent` through `readOpencodeConfig` - a whole-document variant `setup-opencode-assets.js` now exports next to `readOpencodeSection`, both built on one file reader - and the OpenCode edition's `categories` / `agents` from the legacy plugin files (`OPENCODE_CONFIG_DIR` before the global dir, `CONFIG_FILE_NAMES` order), overlaid by the `[opencode]` block of the user omo.json[c]. A legacy file the unification migration already moved is read from the newest `~/.omo/migration-backup-*-opencode-config/<path relative to home>` copy, with a notice naming it. Each `provider/model[:level]` (also the legacy `model(level)`) is translated with `provider-map.json` (for a provider opencode's auth.json holds as an OAuth login, `oauthLogins` first when that provider serves the model, so `openai/gpt-5.5` on a ChatGPT login becomes `chatgpt-subscription/gpt-5.5`) and checked against `bin/lib/engine-models.js` (new): the model ids of `@earendil-works/pi-ai/providers/all` `builtinProviders()`, the catalog model-runtime.js composes the engine from, loaded from the installed senpi without starting it; `anthropic-subscription` mirrors the anthropic catalog as its extension does; plus `<agentDir>/models.json` providers and, on a dry run, the custom providers the provider stage would add. A provider that lists models only at runtime (`refreshModels`) is reported, not trusted. Entries become the native shape: `model`, `models` (a `fallback_models` chain folded behind `model`), `reasoning` (from `reasoning` / `reasoningEffort` / `variant`) and `temperature`; an entry whose every model failed is dropped whole. Agents are carried only for names in senpi-task's `BUILTIN_AGENTS` (pinned by a test), because any other name would become a new promptless agent; `deep` is carried as `deep-low` as the loader canonicalizes it.

`bin/lib/setup-model-choices-import.js` (new) is the stage, the same detect -> preview -> consent -> write shape and `confirm` as the others, run last in `runSetup`. Targets: `<agentDir>/settings.jsonc`, else `settings.json` (settings-manager.js `resolveSettingsSource`), `defaultProvider` + `defaultModel`; the user omo config (`omo.jsonc`, else `omo.json`, else a new `omo.jsonc`, loader/paths.ts) `[native]` block, or `[senpi]` when only that legacy spelling exists: `model_profile`, `categories.<name>`, `agents.<name>`. A key present in the block or the shared base is `skipped-existing`, or `already-carried` when equal. `bin/lib/jsonc-edit.js` (new) inserts each member into the file's own text, so comments and order survive, and refuses (the stage reports, writes nothing to that file) whenever the edited text does not parse back to exactly the intended document. Each edited file gets a `.bak-<timestamp>` copy and an atomic write through a symlink.

### Why

The engine starts an interactive session on the saved settings default (model-resolver.js `findInitialModel` step 3; recommended-models leaves a `settings` provenance alone), while the omo-senpi model-profile component applies Recommended to every fresh headless or desktop session unless `model_profile` is set, and a `provider/model` value there is a pin. Writing only one of the two left the other surface on Recommended.

### Expected merge conflict zones

`bin/lib/setup-import.js` `runSetup` (one added stage call), `bin/lib/setup-opencode-assets.js` (the reader split).

## 2026-09-24 - omo setup carries OpenCode custom providers into models.json and auth.json (#8836)

### What changed

`bin/lib/setup-opencode-providers.js` (new, read-only) reads the `provider` section of the OpenCode user config through the MCP reader's own resolution and merge (`setup-opencode-assets.js` now exports that reader as `readOpencodeSection(files, section, label, notices)`, plus `convertPlaceholders` / `unconvertedPlaceholder`; the MCP path calls it with `"mcp"` and keeps its notices). Each custom provider becomes the engine's `models.json` entry in the shape `model-config-schema.js` `ProviderConfigSchema` validates and `provider-composer.js` `modelFromJson` composes: `name`, `baseUrl`, `api` at provider level, `headers` from `options.headers`, and `models[]` with `id`, `name`, `contextWindow` / `maxTokens` from `limit.context` / `limit.output`, `reasoning`, `input` from `modalities.input` (text/image/video), a per-model `api` when a model names its own `provider.npm`, and `upstreamModelId` when an OpenCode model `id` differs from its key (the engine sends it as the request model id, `model-runtime.js`). The key follows OpenCode's own order (`provider.ts`): `options.apiKey`, else the opencode `auth.json` `api` entry, else the single env var `env` names. A key is escaped with the engine's literal escapes (`$$`, `$!`) and `{env:NAME}` becomes `${NAME}`, so the engine resolves to the bytes OpenCode would have sent.

Two conversions exist because the SDKs disagree about the base URL. `@ai-sdk/anthropic` posts to `<baseURL>/messages` (default `https://api.anthropic.com/v1`) while the engine's Anthropic client appends `/v1/messages` (its builtin base is `https://api.anthropic.com`), so the trailing `/v1` is removed, and an Anthropic base without one is reported instead of guessed. A baseURL that is itself a `{env:...}` or `{file:...}` placeholder has no engine spelling and is also reported.

`bin/lib/setup-providers-import.js` (new) is the stage itself, with the credential and asset stages' detect -> preview -> consent -> write shape and the same `confirm`. A provider id already in `models.json` is `providers-skipped-existing` and its key is not written either, because a key only rides with the provider it belongs to. A key id already in `auth.json` is kept. `models.json` is read comment-tolerant like the engine reads it, left untouched when `providers` is not an object, and written atomically at 0600 with a `.bak-` copy; every other top-level key (`disabledProviders`, ...) is preserved.

`bin/lib/auth-store.js` (new) takes the auth.json read/escape/backup/write code verbatim out of `setup-import.js`, so both stages write keys the same way. `setup-import.js` plans the providers once up front, passes `customProviders` to `printModelReport`, which drops only the placeholder template when a real provider was found, passes the planned ids to the credential stage, which stops listing them as `skipped-unmapped`, and runs the provider stage after the asset stage.

### Why

After #8799 and #8803, custom providers were the one hand-configured OpenCode asset setup did not carry. Once they had been set up by hand, the user was left reading the engine's `models.json` schema.

### Expected merge conflict zones

`bin/lib/setup-import.js` `runSetup` (every setup stage lands there), `bin/lib/setup-models.js` (the report rewrite lane).

## 2026-09-24 - omo doctor reports the OpenCode-edition migration leftovers (#8831)

`omo doctor` said nothing about the machine it had just been migrated from: an `omo` earlier on PATH than omo-ai's, the legacy `oh-my-openagent` / `oh-my-opencode` package still installed globally (the one whose `npm uninstall -g` can take omo-ai's `omo` with it, #8793), and the OpenCode plugin still registered in the OpenCode config. `packages/omo-native/bin/lib/doctor-migration.js` is new and adds three report-only checks, printed right after the `INFO Update:` line; `doctor.js` only imports and calls it.

- PATH: every absolute PATH dir except a project `node_modules/.bin` is scanned for `omo` (plus `.cmd`/`.ps1`/`.exe` on Windows). Each entry's owner is the nearest `package.json` above its resolved symlink or above the package path its launcher shim names; a Codex Light wrapper (`# OMO_GENERATED_RUNTIME_WRAPPER`) is `lazycodex@<cached version>`. Every entry before omo-ai's own, or every entry when omo-ai is not on PATH, gets a `WARN another omo precedes omo-ai on PATH: <file> (<owner>)`. The fix is `bunx oh-my-openagent@beta install --platform=native` when the installer repairs that owner (oh-my-openagent / oh-my-opencode / lazycodex); otherwise it is "remove that file, or move <omo-ai bin dir> ahead of <dir> on PATH". The owner rules mirror `packages/omo-opencode/src/cli/install-native/legacy-omo-bin.ts`, which omo-native cannot import.
- Legacy package: `oh-my-openagent` / `oh-my-opencode` under an npm global prefix (`npm_config_prefix`, `~/.npmrc` `prefix=`, and the prefix implied by every PATH bin dir) or under the bun global tree (`$BUN_INSTALL/install/global/node_modules`, default `~/.bun`). The warning names the package dir. For npm the remove command is `npm uninstall -g <pkg>`, followed by the doctor's own update command if `omo` disappears; for bun it is `bun remove -g <pkg>`.
- OpenCode registration: every server config file `bin/lib/setup-opencode-assets.js` `opencodeConfigSources` names (the global dir's `config.json` / `opencode.json` / `opencode.jsonc`, `$OPENCODE_CONFIG`, then `~/.opencode` and `$OPENCODE_CONFIG_DIR`, layered the way OpenCode reads them), plus `tui.json` / `tui.jsonc` in each of those dirs, is parsed with `bin/lib/jsonc.js`. Any `plugin` entry naming a legacy package (`<pkg>`, `<pkg>@...`, `<pkg>/tui...`, string or `[name, options]` tuple) yields one `INFO OpenCode still loads the <pkg> plugin (<files>)` line. An unparsable file is skipped because OpenCode reports its own config errors.

Nothing is deleted or rewritten. `runDoctor` options gain `env` / `homeDir` / `platform`, following the existing `env` injection, so `test/doctor-migration.test.ts` runs every check against fixture trees and never reads the real PATH or home.

## 2026-09-24 - omo update runs the detected package-manager command (#8830)

### What changed

`bin/lib/package-paths.js` `updateTarget()` keeps `manager` and `command` and adds `argv` plus, for a bun-global layout, `env.BUN_INSTALL`. The printed bun command is `bun add -g omo-ai@beta`; the `--cwd <package dir>` form is dropped because bun ignores `--cwd` for `-g` and still installs into the ambient `BUN_INSTALL` / `~/.bun`. `bin/lib/self-update.js` is new: it prints the command, returns on `--dry-run`/`--print`, otherwise spawns through `runChild` (injectable `run` for tests), streams stdio, and reports before/after versions or a non-zero retry line. `bin/lib/launcher.js` `isSelfUpdate` calls it. Tests in `test/self-update.test.ts` and `test/launcher.test.ts`.

### Why

`omo update` did not update. The copy-paste command was also wrong for bun-global installs that were not the ambient prefix.

### Why an extension could not handle it

Self-update is answered in the launcher before the engine is spawned, so the product package (not the pinned engine) is what moves.
## 2026-09-24 - omo setup imports every OpenCode key an omo provider can serve, and names the real sign-in command (#8799)

### What changed

`bin/lib/provider-map.json` drops `excludedHostedGatewayIds` entirely and re-derives `builtinProviderIds` from the pinned engine's `builtinProviders()` verbatim (45 -> 47 ids: `opencode` and `opencode-go` were being filtered out). `providers` gains `zai-coding-plan -> zai`. Two new fields carry the OAuth story: `oauthProviderIds` (the engine's builtin OAuth providers, verbatim) and `oauthLogins` (a source OAuth id -> the omo provider to run `/login` for, for the ids that differ: `openai`/`openai-codex` -> `chatgpt-subscription`, `claude-sdk-oauth` -> `anthropic-subscription`, `kimi-for-coding` -> `kimi-coding`).

`bin/lib/setup-guidance.js` is new and owns one thing: what to tell the user about credentials setup found but could not copy. It replaces the single closing line that told the user to run `omo auth` to sign in - `omo auth` has no sign-in, it only prints or checks credentials that already exist. Each skipped OAuth id now gets its own line naming the interactive command (run `omo`, then `/login <provider>`), and each unmapped API key gets the reason plus the next step (define the provider and baseUrl in the engine's `models.json`, then `/login` it). `bin/lib/setup-import.js` reads the provider map once in `runSetup` and threads it into the plan build and both printers, so the dry-run preview shows the same guidance the real run does.

`test/setup-guidance.test.ts` is new (guidance rendering + the provider-id resolution table). `test/provider-map-registry.test.ts` drops its `EXCLUDED_BUILTIN_PROVIDER_IDS` filter, so the map is now pinned equal to the engine registry, and adds an OAuth-map contract test. `test/setup-import.test.ts` covers the wider import set end to end and asserts the `omo auth` string is gone.

### Why

An OpenCode user whose credentials were only `zai-coding-plan`, `opencode-go` and an OAuth login finished `omo setup` with zero usable providers and an instruction that goes nowhere. The engine evidence contradicts the exclusion: `opencode` ("OpenCode Zen", baseUrl `https://opencode.ai/zen`) and `opencode-go` ("OpenCode Go", `https://opencode.ai/zen/go`) are first-class builtin providers authenticating with the same `OPENCODE_API_KEY` the source file holds, and the engine's `zai` baseUrl (`https://api.z.ai/api/coding/paas/v4`) is byte-identical to models.dev's `zai-coding-plan` endpoint. None of the three can fail for an endpoint reason, so none of them belongs on an exclusion list; the list is now empty and gone. The downstream cost of under-importing is real: with only `kimi-coding` present, the default `quick` category has no model in its chain, so memory and `task(category=quick)` fail at runtime.

### Why an extension could not handle it

The provider map and the setup import flow are this package's own surface; the engine has no view of another harness's auth file.

### Expected merge conflict zones

`bin/lib/provider-map.json` (every senpi pin bump re-derives it), `bin/lib/setup-import.js` print helpers.

## 2026-09-24 - omo setup carries over OpenCode MCP servers and global skills, not just credentials

### What changed

`bin/lib/setup-opencode-assets.js` (new) reads the OpenCode user-scope config the way opencode 1.18 loads it: `config.json`, `opencode.json` and `opencode.jsonc` in `$XDG_CONFIG_HOME/opencode` (else `~/.config/opencode`) deep-merged in that order, then `$OPENCODE_CONFIG`, then `opencode.json[c]` in `~/.opencode` and `$OPENCODE_CONFIG_DIR` (a layer on top of the global dir, not a replacement for it), plus the skill trees (`skills/`, then `skill/`) of each of those directories, and converts what it finds to the shapes the engine reads. `type: "local"` becomes `type: "stdio"` with the head of `command[]` as `command` and the tail as `args`, `environment` becomes `env`, `cwd` carries over, `type: "remote"` becomes `type: "http"`, `oauth: false` becomes `auth: false`, and an `oauth` client becomes the engine's `oauth` (`clientId`, `callbackPort`, space-separated `scope` as `scopes`; a `clientSecret` or `redirectUri` has no engine field and is reported). OpenCode's `{env:NAME}` placeholders become the engine's `${NAME}`; a server left with a `{file:...}` or non-identifier `{env:...}` placeholder is refused with a notice, as is one the engine's interpolation rejects (`$(` anywhere, or a value starting with `!`). A skill dir without a `SKILL.md`, or whose frontmatter has no `description` (the engine drops those), is reported and skipped. `bin/lib/jsonc.js` (new) is the string-aware comment and trailing-comma stripper the `.jsonc` path needs - a `,}` inside a string is data - and it drops a UTF-8 byte order mark; strict JSON is tried first so the common file pays nothing.

`bin/lib/setup-assets-import.js` (new) owns the asset stage end to end: classify against what the target already has, print the preview, ask, write. MCP servers merge into the engine's GLOBAL `<agentDir>/mcp.json` under `mcpServers`, preserving every other key in that document, with a timestamped `.bak-` copy and an atomic 0600 write; skills are copied into the GLOBAL `<agentDir>/skills/<name>/`. An existing server name or skill directory is never overwritten - it is reported as `mcp-skipped-existing` / `skills-skipped-existing` - and a skill named like one in the plugin's `plugin/skills` is reported as `skills-skipped-bundled`, because the engine loads the user root first and the first skill of a name wins, so the copy would replace the bundled skill. An existing `mcp.json` that does not parse, or whose `mcpServers` is not an object, is left untouched.

`bin/lib/setup-import.js` splits the credential stage into `importCredentials` and calls the new asset stage after it, passing its own consent prompt so both stages ask the same way. `--dry-run` previews assets and writes nothing; `--yes` accepts both stages.

`test/setup-opencode-assets.test.ts` and `test/setup-assets-import.test.ts` are new: the first pins the conversions, the jsonc edge cases and the refusal rule, the second drives the real launcher end to end for import, no-overwrite, bundled-name skills, a malformed target, dry-run and idempotency, and loads the written `mcp.json` through the pinned engine's own `loadMcpConfig` so any field the engine rejects fails the test.

### Why

An OpenCode user's MCP servers and skills are most of their setup, and `omo setup` imported none of it. The onboarding skill's migration lane filled the gap by hand and filled it wrong: it wrote a GLOBAL OpenCode MCP server into the PROJECT `.mcp.json`, so a fresh session in any other directory could not see it. The engine reads global servers from `<agentDir>/mcp.json` (always trusted) and global skills from `<agentDir>/skills`, which is where a global server and a global skill belong.

A server whose config contains shell command substitution is deliberately dropped with a notice rather than copied: the engine's MCP interpolation rejects `$(` and throws for the whole file, so copying one such value would take every other server down with it.

### Why an extension could not handle it

Reading another harness's config directory and writing the engine's own global config before the engine starts is the launcher's job; an extension only runs once the engine is already up.

### Expected merge conflict zones

`bin/lib/setup-import.js` `runSetup` tail.

Follow-up: the sign-in guidance is printed once, with the plan. `printCounts` used to repeat it, so a `--yes` run showed the same `/login` lines twice (pinned by two `setup-import.test.ts` cases, both RED at `Received: 2` before the change).

Review follow-ups: an imported opencode key is written with `$` and `!` escaped (`$$`, `$!`). The engine resolves every stored `api_key` as a config value - a leading `!` runs a shell command, `$NAME` / `${NAME}` interpolate the environment - while opencode keeps the key verbatim, so a key holding either character was rewritten or executed at read time; `setup-import.test.ts` now resolves the stored value through the engine's own `resolveConfigValue` and expects the source bytes back. The OAuth guidance reads the engine's auth store and says a login is already done when an OAuth entry exists under the target provider, so a re-run no longer repeats `/login` for it. `provider-map-registry.test.ts` reads `ANTHROPIC_SUBSCRIPTION_PROVIDER_ID` from the engine instead of hand-typing it.

## 2026-09-23 - the comment-checker runtime dependency is removed again; the extension downloads the pinned release (#8247)

### What changed

`package.json` drops the `@code-yeongyu/comment-checker` runtime dependency that #8745 (below) declared earlier today and that shipped in 5.0.0-beta.87, and `bun.lock` loses its record. `test/package-shape.test.ts` replaces the "declares comment-checker" and "pin is exact" assertions with the inverse: the dependency is absent while asserting that the shipped extension bundle (`packages/omo-senpi/plugin/extensions/omo.js`) carries the pinned-release downloader (`code-yeongyu/go-claude-code-comment-checker`, `/releases/download/v`, `comment-checker_v`). `test/packed-install.test.ts` asserts, on the packed consumer, that `@code-yeongyu/comment-checker` is installed nowhere in the consumer tree and is not resolvable from the installed extension's directory (the plugin payload itself is a `build:omo-native` output, absent in the root test shard, so the downloader-in-bundle assertion lives only in `package-shape.test.ts`).

### Why

A native install had no checker at all, and on a 1.3.x bun the miss escaped as `Extension error (...omo.js): ResolveMessage: Cannot find module '@code-yeongyu/comment-checker'` after every successful write-like tool result. #8248 and #8745 declared the package; it unpacks to 267,670,796 bytes (every platform's binary, 261,416 KiB on disk against 274,732 KiB for the whole engine), which is why #8256 removed it from the OpenCode edition on 2026-09-14. #8745 also left the Bun 1.3.x `ResolveMessage` leak in place, reasoning from Bun 1.4.x where the value is an `Error`; on Bun 1.3.14 it is not, and `bun add -g` installs re-execute under the bun that installed them with no version floor. The fix lives in `packages/omo-senpi` (lazy pinned-release download into the cache both editions share, plus the ResolveMessage predicate); these tests are the guard that keeps the native package on that path.

### Why an extension could not handle it

The package manifest and the packed-install contract are this package's own surface.

### Expected merge conflict zones

`test/package-shape.test.ts` (dependencies block), `test/packed-install.test.ts` (first test's tail).

## 2026-09-23 - omo-ai declares the comment-checker runtime dependency (#8247)

### What changed

`package.json` lists `@code-yeongyu/comment-checker` at an exact version alongside the engine and the
codemode parser. The shipped extension resolves that package after a write-like tool result, so an
install that had no other copy of it raised `Cannot find module '@code-yeongyu/comment-checker'`.

### Why

The dependency was implicit: it resolved on machines where another workspace or a global install
happened to provide it, and failed on a clean global install of the published package.

### Verification

`bun test packages/omo-native/test/package-shape.test.ts` pins the declaration and its exact pin
(12 pass). A clean `npm i omo-ai@5.0.0-0.beta.86` prefix resolves the package only once the
declaration is present.

## 2026-09-23 - the launcher prepares an engine postinstall never touched (#8713)

### What changed

`bin/senpi-patch.mjs` keeps resolving the engine root and now only calls `prepareInstalledEngine` and writes the stamp. The preparation moved into `bin/lib/engine-prepare.js` (orchestrator plus the `.omo-engine-prepared` stamp, holding the omo-ai package version, inside the engine tree) and `bin/lib/claude-code-floor.js` (the Claude Code UA floor, unchanged logic). `launcher.js` routes every engine start (`spawnSenpi`, `engineHostCall`, `omo daemon attach`) through `preparedSenpi()`, which calls `ensureEnginePrepared`: a matching stamp costs one small read; a missing or foreign stamp prepares and restamps; a failure prints `omo: could not prepare the installed engine (...); reinstall with: ...` and the launch continues.

### Why

postinstall is skipped under `ignore-scripts=true` and by Bun's untrusted-postinstall default, and nothing noticed: beta.85 installed that way ran without the RPC stream guard and advertised `claude-cli/2.1.251`.

### Why an extension could not handle it

The preparation rewrites the installed engine's files before the engine starts; no extension runs that early.

### Expected merge conflict zones

`bin/senpi-patch.mjs`, `bin/lib/engine-prepare.js`, `bin/lib/claude-code-floor.js`, the engine-start call sites in `bin/lib/launcher.js`, `test/packed-install.test.ts`.

## 2026-09-23 - Claude Code UA floor reaches the bundled engine and rises to 2.1.280

### What changed

`bin/senpi-patch.mjs` raises `claudeCodeVersionFloor` from `2.1.251` to `2.1.280` and applies the
floor to every `claudeCodeVersion` declaration under the engine's `dist/bundle/` as well as the
existing `@earendil-works/pi-ai/dist/api/anthropic-messages.js` target. Only the version string of a
below-floor declaration is rewritten; at-or-above declarations stay byte-identical, and a bundle
with no declaration fails installation with `omo-ai: unsupported Senpi dist/bundle`.

### Why

Claude Opus 5.5 rejects OAuth requests advertising Claude Code below 2.1.280
(`claude_code_version_too_old`), and senpi 2026.9.22-4 made `claude-opus-5-5` the recommended
Anthropic model and the first rung of the Fable fallback ladders. The launcher runs the engine's
pre-linked `dist/bundle/cli.js` whenever it exists, and that bundle inlines its own
`claudeCodeVersion`, so the pi-ai-only floor never reached the running engine: raising the floor
alone still advertised `claude-cli/2.1.251`.

### Why an extension could not handle it

The header is assembled inside the engine's Anthropic client before any extension hook runs; the
postinstall preparation of the installed engine is the only omo-owned point that reaches it.

### Expected merge conflict zones

`bin/senpi-patch.mjs` floor constant and the bundle pass; `test/senpi-patch.test.ts`.

## 2026-09-21 - POSIX launchers replace themselves with the engine (#8560)

### What changed

The Node-to-Bun handoff, engine launch and provisioned executable handoff use
`execve` on POSIX, with argv[0] included and the existing environment preserved.
Windows, unavailable execve and thrown execve keep the async child fallback.
Daemon attach remains spawn-based. The PTY probe now checks the launcher PID
itself for engine identity before looking at descendants.

### Why

The previous spawn-and-wait paths kept redundant runtime processes alive for
the whole session. Replacing the process preserves its PID and stdio without
retaining that wrapper.

### Why an extension could not handle it

These handoffs run before the engine loads extensions.

### Expected merge conflict zones

`bin/lib/launcher.js`, `bin/lib/bun-runtime.js`, `compile-entry.ts`, their focused
tests, the PTY QA script and the runtime-policy paragraph in `AGENTS.md`.

## omo daemon reaches the launcher, the compiled entry and doctor

`omo daemon attach <launch args>` continues as a normal launch whose environment points the engine at
the shared socket. `omo doctor` gains one `INFO Daemon:` line (not running / pid, instance, engine,
sessions, zombies) - never a FAIL, since a machine without a daemon is healthy. The compiled binary
reaches the engine's host CLI by re-running ITSELF with `host ...` (an early command that goes to the
engine untouched); spawning a node path there would re-enter omo and leave a phantom session.

## omo daemon - the operator's view of the shared engine host

`omo daemon run|attach|status|stop|handoff` (`bin/lib/daemon.js`) wraps the engine's `senpi host`.
The wrapper owns three things and deliberately nothing else: the launch spec under the plugin root
is the argv source, `omo.json` `task.host_engine_policy` / `task.host_idle_exit_ms` is where the
policy comes from, and every outcome has a named exit code (2 usage, 3 not running, 4 win32,
5 the engine refused) so a script never parses prose. `run` and `attach` are omo's words for the
engine's `ensure`; `status` and `stop` do not need a launch spec and still work without one.

## 2026-09-17 — stamp the engine build epoch into compiled binaries

`build-info.ts` derives `EngineBuildStamp { scheme, epoch, sha7, source }` from omob
`OmoBuildInfo.engine` (commit + committedAt) or, for a release compile, from the pinned
`@code-yeongyu/senpi` package.json (`gitHead` plus `committedAt` / `gitCommittedAt` /
`gitHeadCommittedAt`). A missing timestamp is scheme `nodef` with epoch 0 — never `Date.now()`.

`compile-entry.ts` `versionLine` records which path the build took: omob `--version` includes
`+<epoch>.<sha7> (scheme epoch)`; a define-less release prints `scheme nodef`.

`script/engine-build-defines.ts` turns an epoch stamp into bun `--define SENPI_BUILD_EPOCH=…`
`--define SENPI_BUILD_SHA7="…"` and omits both for `nodef`. `script/build-omo-binary.ts` passes
those defines on every `bun build --compile` that has a stamp; `build-omob.ts` inherits them
through `--build-info`. Correctness of handoff does not depend on the define: a missing define
is scheme `nodef`, which per I2 never initiates a handoff.

Refs #8415.

## 2026-09-21 - Remove unused compiled-launcher import after #8568

### What changed

Removed the unused `spawn` import from `compile-entry.ts`. The `spawnSync`
import and signal-aware `runChild` fallback remain.

### Why

The imported binding had no references outside its declaration. Keeping it
suggested that the compiled launcher still used that child-process API.

### Why an extension could not handle it

This is a source cleanup in the compiled launcher, before extension loading.

### Expected merge conflict zones

The import list in `compile-entry.ts`. No runtime behavior or Windows paths changed.

## 2026-09-28 - compiled omo update resolves channel, flavor and destination

### What changed

`omo update` on a compiled release binary now asks GitHub for the newest release on the build's
own channel (stable builds only move to stable releases, betas follow the newest release of either
kind), picks the asset the binary was built as, and prints a version-pinned command that downloads
beside the running executable and swaps it in (`mv` on POSIX, `Move-Item` on Windows, no
`chmod` there). An up-to-date binary says so; a failed lookup exits 1 with the releases page.
`script/build-omo-binary.ts` stamps `releaseTarget` (for example `linux-x64-musl`) into the
embedded runtime-manifest.json, outside the payload digest. The TUI update notice of a compiled
release build now says `omo update`. Logic lives in `compiled-update.ts`.

### Why

The old line always fetched `releases/latest/download/omo-<os>-<arch>` into the current
directory: musl and baseline builds got the glibc / AVX2 asset, the running binary was never
replaced, the GitHub Latest badge (which betas also receive) moved stable users to betas, and the
Windows line ended in `chmod`.

### Why an extension could not handle it

`omo update` is answered by the compiled entry before any extension loads.

### Expected merge conflict zones

`updateHint` / the `main()` fast path in `compile-entry.ts`, and the manifest write in
`script/build-omo-binary.ts`.

## 2026-09-28 - doctor recognizes a standalone omo binary

### What changed

`omo doctor` classifies an `omo` on PATH as a standalone OmO binary when it resolves to
`~/.omo/binary-runtime/<version>/omo` or is byte-identical to that provisioned copy (size plus a
64 KiB head and tail sample; the binaries are ~100 MB). Standalone binaries and omo-ai are both
OmO installs: when both are on PATH one warning names the one that runs, the one that never runs,
and how to keep one. Legacy or foreign `omo` files ahead of the first OmO install keep their
warning, now naming that install. The compiled binary's `omo doctor` prints the same migration
section, without the npm restore note. Detection lives in `bin/lib/standalone-binary.js`.

### Why

A curl-installed release binary had no npm owner, so the npm doctor called it an "unknown owner"
file to delete, and the compiled doctor never reported an omo-ai install shadowed by it.

### Why an extension could not handle it

Doctor runs from the launcher and the compiled entry, before extensions load.

### Expected merge conflict zones

`runCompiledDoctor` in `compile-entry.ts` and `formatMigrationLines` in `bin/lib/doctor-migration.js`.
