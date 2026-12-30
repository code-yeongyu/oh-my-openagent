# Auto update checker

Session tier hook that shows the startup toasts, checks npm for a newer plugin version and installs it when `auto_update` is on (the default).

## Schedule

- `hook.ts` schedules the startup check when the hook is created; the first event only schedules it if that has not happened. CLI run mode (`OPENCODE_CLI_RUN_MODE=true`) never schedules it.
- After a successful check it checks again every 6 hours. Failed fetches retry after 1, 5, 15 and then 60 minutes.
- A local development install shows its own toast and skips the update check.
- Repeated notices for the same result are suppressed by `noticeKey`.

## Update decision (`hook/background-update-check.ts`)

1. Resolve the channel from the pinned version, or from the current version if none is pinned (`version-channel.ts`), then read that npm dist-tag.
2. Stop unless the registry version is strictly newer. Never offer a downgrade: the tag can lag behind a newer local install.
3. With `auto_update: false` or a user-pinned version, notify only.
4. If the plugin runs from an OpenCode-managed sandbox, stage the new version beside it and switch the spec symlink (`checker/sandbox-stage.ts`). If staging fails, schedule removal at process exit (`checker/sandbox-refresh.ts`).
5. Otherwise sync the cache `package.json`, invalidate the cached package and run `bun install`.

## Traps

- OpenCode reads a sandboxed plugin from its per-spec directory under the cache's `packages/`, and it never re-resolves while that directory exists. Installing into the flat cache does not update it (#4318, #5367).
- Do not delete the live sandbox during a session. Bundled skills, the `./tui` export and lazy chunks still load from it.
- The checker can run in a Worker that never emits `exit`. The refresh request is therefore a marker file that any plugin entry point can act on when it exits.
- The package is published under two names. Code that reads an installed package must accept every name in `ACCEPTED_PACKAGE_NAMES`; code that writes uses `PACKAGE_NAME`.
- The startup banner shows the bundled version, while the update check compares the cached version.

## Tests and consumers

- Tests that need `mock.module()` live in `../zauc-mocks-bg/`, `../zauc-mocks-cache/`, `../zauc-mocks-ws/` and `../zauc-sync-mocks/`.
- `src/cli/` (doctor, get-local-version, install-native) imports the channel and version helpers from here.
