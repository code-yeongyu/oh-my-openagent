# Comment checker hook

Tool Guard hook that runs the external `comment-checker` binary on edited code and appends its findings to the tool output. The edit has already been written at that point: the hook asks the agent to fix comments, it does not block the edit.

## Flow

1. `tool.execute.before` stores the arguments of `write`, `edit` and `multiedit` by `callID` (`pending-calls.ts`, 60 s TTL).
2. `tool.execute.after` skips output that looks like a tool failure, then takes the stored call. For `apply_patch` it reads the edits from the result metadata instead.
3. `cli-runner.ts` runs the binary and appends its message to `output.output`.

## When the binary does not run

- `processWithCli` continues only if `newString` adds a comment line that `oldString` lacked. A `write` call (which has `content`) and a `multiedit` call (which has `edits`) have no `newString`, so they are recorded but never checked.
- Each session is checked at most once per 30 s for `edit`. The window starts when the check runs, even if it finds nothing.
- Only one check runs at a time. A call that arrives during another check is skipped, not queued.
- `apply_patch` edits bypass the first two filters.

## Binary

- The detection rules live in the binary, not in this repository.
- Start a comment with `// @allow` to keep a legitimate one. Use it sparingly, because it bypasses the check.
- Resolution order is in `cli.ts`: package or current cached binary, then `PATH`, then a download from the pinned GitHub release on first use (`downloader.ts`).
- The pinned version is `COMMENT_CHECKER_RELEASE_VERSION` in `packages/comment-checker-core/src/release.ts`.
- The cache slot is shared with OmO Native. A cached binary counts only if its recorded version matches the pin (#8850).
- If no binary is available, the hook does nothing. `src/cli/doctor/checks/tools.ts` reports a missing binary.

## Config and debugging

- `comment_checker.custom_prompt` replaces the warning text; `{{comments}}` is the placeholder for the findings. It is the only option.
- Disable the hook with `"disabled_hooks": ["comment-checker"]`.
- `COMMENT_CHECKER_DEBUG=1` writes `comment-checker-debug.log` to the OS temp directory.
- Tests inject a fake `cliRunner` as the second argument of `createCommentCheckerHooks`.
