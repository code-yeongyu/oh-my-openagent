# config-watch component

Registers the resolved user and project `.omo` configuration chain with Senpi's optional `config-watch` event protocol, and tells the model how a config edit takes effect.

## Files

| Path | Purpose |
|------|---------|
| `index.ts` | Registration, re-registration, rejection retries and disposal. |
| `paths.ts` | Watch targets, the protected-path filter and the creation-discovery flag. |
| `validate.ts` | Dry-run validation: a reload is rejected when the edit introduces new config diagnostics. |
| `apply-guidance.ts` | The `## Applying omo config changes` system-prompt section. |

## Watch targets

- Keep every filter glob anchored with a leading `/`. Senpi turns a `dir` target into a recursive watch and matches an unanchored glob at any depth, so it would hash the whole runtime state under `.omo`.
- Creation watches walk up from the cwd and stop at the nearest directory holding `.git`. They never include the user config directory's parent, anything containing it, or the filesystem root, because on macOS such a watch wakes the session on every write beneath it. Existing `.omo` directories above the project root stay watched.
- When the user config directory does not exist yet, one target watches its parent for that directory name only.
- `isSenpiRestrictedTarget` mirrors the host's own rule. It drops a target that covers `auth.json`, `sessions` or `logs` in the agent directory unless anchored globs prove that no watched path touches them.
- `userConfigCreationDiscovery` is derived from the targets that survive the filter, never from directory existence, so it cannot claim a watch the host refused. `reload_required` means that a later user config directory is found only after a full reload.
- Project and user directories on a Plan 9 mount (WSL drives) are not watched.

## Registration

- Never emit the register event from inside a Senpi event dispatch. The host answers `ready` and `rejected` on the same synchronous stack, so a direct re-emit recurses until the stack overflows. `scheduleEmitRegistration` defers it by one zero-delay timer.
- Do not `unref()` that timer: under Bun on Windows an unref'd one-shot timer can starve.
- Rejection retries are capped at three per target fingerprint. A changed payload resets the budget.
- When a second live omo extension registers the same id, the earlier instance disposes itself. Two live instances would otherwise rebuild the watch forever.
- A host without the optional events capability gets one warning and no watch.

## Apply guidance

The section is chosen from `ctx.mode` and, for `rpc`, from the system prompt options' surface (`app` or `chat` is the OmO app). Only the terminal UI may be told about `/reload`; every other surface has no slash commands. An unknown mode leaves the prompt unchanged.
