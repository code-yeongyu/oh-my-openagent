# src/cli/doctor/ - Health Diagnostics

`doctor` runs one set of checks per edition: `getAllCheckDefinitions()` for OpenCode, or `getCodexCheckDefinitions()` for Codex. `framework/doctor-target.ts` picks the edition. The flags are `--status` (compact), `--verbose` and `--json`.

## Layout

| Path | Purpose |
|------|---------|
| `runner.ts` | Runs all checks in parallel, computes the summary and the exit code |
| `checks/index.ts` | Registration for both editions |
| `checks/` | One file per check, plus helpers with a shared prefix (`system-*`, `tools-*`, `model-resolution-*`) |
| `framework/types.ts`, `constants.ts` | Result types, check ids and names, `EXIT_CODES`, `MIN_OPENCODE_VERSION` |
| `framework/formatter.ts`, `format-*.ts` | Default, status, verbose and JSON output |

Some files in `checks/` are not registered checks:

- `legacy-config-leftovers.ts` is called by the config check.
- `dependencies.ts` is called by the tools check.
- `latest-version.ts` runs beside the checks. It fetches the npm dist-tags of the installed edition for the summary line, and an unreachable registry prints `could not check` instead of failing.

## Behavior to preserve

- One 30-second timeout covers the whole run, not each check. When it fires, the result is a single failed `Timeout` entry.
- A check that throws becomes a `fail` result in `runCheck`, so one broken check cannot stop the others.
- Statuses are `pass`, `warn`, `fail` and `skip`. Only `fail` makes the exit code 1; warnings exit 0.
- `deprecated-reasoning-keys` skips harness blocks such as `[opencode]` and the `provider_options` containers. Provider-native keys are valid there and must not be flagged.

## Adding a check

1. Create `checks/{name}.ts` with a function that returns a `CheckResult` (`name`, `status`, `message`, `issues`, optional `details` string array).
2. Register it in `checks/index.ts`, or call it from the category check it belongs to.
3. Add its id and name to `CHECK_IDS` and `CHECK_NAMES` in `framework/constants.ts`, unless you register it with a literal id.
