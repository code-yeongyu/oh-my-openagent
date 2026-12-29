# Rules injector

Tool Guard hook that appends matching rule files to the output of file tools. It does not inject `AGENTS.md`; that is the job of `../directory-agents-injector/` or of OpenCode itself.

## Flow

1. `tool.execute.after` handles `read`, `write`, `edit`, `multiedit` and `apply_patch`.
2. The path comes from the result's `metadata.filePath`, or from its title. For `apply_patch`, `apply-patch-paths.ts` returns every added, updated or moved-to file and skips deleted ones.
3. `findRuleFiles` collects candidates, and `rule-match-reason.ts` keeps those whose frontmatter applies to the path.
4. Matches are appended closest first. Each one goes through the dynamic truncator, which adds a note naming the file when it cuts content.

`tool.execute.before` is an intentional no-op.

## Where rules come from

Discovery and matching live in `packages/rules-engine`; `finder.ts`, `matcher.ts`, `parser.ts` and the scanner files here re-export them. Change the behavior there.

- From the file's directory up to the project root: `.omo/rules`, `.claude/rules`, `.cursor/rules`, `.github/instructions` and the deprecated `.sisyphus/rules`.
- At the project root: `.github/copilot-instructions.md`, which always applies.
- In the user's home: `~/.omo/rules`, `~/.opencode/rules`, `~/.claude/rules` and the deprecated `~/.sisyphus/rules`. `claude_code.hooks: false` skips `~/.claude/rules`.
- Project candidates must resolve inside the project root, so a symlink cannot pull in outside files.

## Deduplication

- A rule is injected once per session, tracked by real path and by content hash. The record is saved under OpenCode's storage directory (`storage.ts`), so it survives a restart.
- `transcript-hydration.ts` also marks rules already present in the session transcript as injected.
- `session.compacted` clears the record, because the injected text may be gone from the context.
- Parsed rules, directory scans and match decisions have separate caches. Clear them together in `clearSessionState` in `hook.ts`.
