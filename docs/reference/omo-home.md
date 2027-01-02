# The omo home: `OMO_HOME` and `--omo-home`

Everything omo keeps for a user lives in one directory, the **omo home**. By default that is `~/.omo`.
`OMO_HOME` (or the `--omo-home` flag) moves all of it. An app that ships its own copy of omo uses this so its
copy runs next to the user's own omo without reading or writing the user's state.

## Setting it

| Spelling | Effect |
|---|---|
| `OMO_HOME=<dir>` | Applies to the process and every process it starts. A relative path is resolved against the working directory. A blank value counts as unset. |
| `omo --omo-home <dir> ...` / `omo --omo-home=<dir> ...` | Sets `OMO_HOME` to the absolute path of `<dir>` before anything else runs, then removes the flag from the arguments. It can appear anywhere before a `--`; when given more than once, the last one wins. A flag with no directory exits with status 2. |

Both entry points accept the flag: the compiled `omo` binary and the npm `omo-ai` launcher.

## What moves

With `OMO_HOME` set, each of these lives under `<OMO_HOME>` instead of `~/.omo`:

- `binary-runtime/<version>/`: the runtime a compiled `omo` provisions on its first start and then runs from. Two
  installs of the same version with different omo homes never share a runtime, and pruning one cannot remove the
  other's.
- `binary-runtime/claude-code/`: the Claude Code executable a compiled `omo` downloads for the `anthropic-subscription`
  lane, shared by every runtime beside it. Starting a session removes the copies no remaining runtime pins, and removes
  nothing when a runtime's pin cannot be read.
- `agent/`: the engine's agent dir (settings, auth, models, sessions, the gateway store).
- `omo.json` / `omo.jsonc`: the user config layer, plus the config-migration journal, lock and backups.
- `account-state/` and `session-locks/`: omo account sign-in state. `omo account show`, sign-in and sign-out read and
  write only the omo home, so a bundled omo starts signed out even when the user's own omo is signed in. The keychain of
  the operating system is shared by every omo of a user, so each omo home other than `~/.omo` has an entry of its own
  there. An existing sign-in is not copied into a new omo home. On a Mac, OmO's own keychain (`omo account store`) exists
  once per user and serves the default omo home alone; the others use the login keychain.
- `device-service/`: the device service's state dir, on every platform. An explicit device-service state-dir
  override still takes precedence.
- `engine-trust/`, `memory/` (unless `OMO_MEMORY_HOME` is set), `cache/`, `engines/`, `runtime/`, `lsp-daemon/`,
  `wt/`, `teams/`, `rules/`, `install.json`, `remote-sessions.json` and other omo-owned files.

`OMO_CODING_AGENT_DIR` still overrides the agent dir alone, as it always has. `OMO_HOME` moves the agent dir along
with everything else.

## What does not move

`HOME` is left unchanged. Tools the engine starts (git, shells, language servers, other CLIs) still see the user's real
home and configuration. The project-level `.omo` directory inside a repository is project config, not part of the omo
home, and stays where it is.

## Unset

Without `OMO_HOME` or `--omo-home`, every path stays exactly where it was: `~/.omo`.

## Verifying isolation

`script/qa/omo-home-isolation.ts` runs a compiled `omo` with a scratch `HOME` that holds a sentinel `~/.omo` and a
separate `OMO_HOME`. It traces every file access with `strace` (Linux) and fails if any access touches the sentinel
`~/.omo`. It also compares a tree hash of the sentinel before and after the run.
