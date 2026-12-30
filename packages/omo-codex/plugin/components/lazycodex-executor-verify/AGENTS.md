# lazycodex-executor-verify: worker evidence gate

A `SubagentStop` hook for `lazycodex-worker-low`, `-medium` and `-high`. A worker that stops without a valid evidence receipt is sent back to work. Reviewer and QA roles are not gated. Component conventions are in `plugin/AGENTS.md`.

## Receipt contract

- `last_assistant_message` must contain `EVIDENCE_RECORDED: <path>`. The first match wins, and the path is a single token without spaces.
- The path must resolve to a regular file strictly inside `<cwd>/.omo/evidence/`, checked on real paths. Symlinks and directories are rejected.
- The trimmed content must be at least 40 characters, and the file must not be older than the transcript's creation time. If the transcript cannot be read with `stat`, the age check is skipped.
- `stop_hook_active: true` does not bypass the check.

A stop without a valid receipt passes in only two cases: after 3 blocked attempts (`MAX_ATTEMPTS` in `src/state.ts`), or when the transcript shows context pressure. Malformed input, unknown events and other agents pass silently with exit 0.

## Where to look

| Task | Location |
|------|----------|
| Receipt validation | `src/codex-hook.ts` |
| Attempt counter | `src/state.ts`, stored under `<cwd>/.omo/lazycodex-executor-verify/` |
| Block message | `directive.md`; keep both `{{...}}` placeholders and the literal final-line contract |
| Worker side of the contract | `../ultrawork/agents/lazycodex-worker-{low,medium,high}.toml` |
| Contract tests | `plugin/test/aggregate-hooks.test.mjs`, `plugin/test/component-hook-contract-cases.mjs` |

## Notes

- The gated agent names appear in the matcher of both hook files and in `RECEIPT_ENFORCED_AGENTS`; change all three together.
- The aggregate hook file is `plugin/hooks/subagent-stop-verifying-lazycodex-executor-evidence.json`.
- A blocking response contains only `decision: "block"` and `reason`. A passing stop prints nothing.
- `directive.md` is read at runtime relative to `dist/`, so it must stay at the component root and in `package.json` `files`.
- `npm test` builds first, then runs vitest.
