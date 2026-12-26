# comment-checker: PostToolUse comment check

Runs the comment-checker binary after file edits and returns its findings as Codex hook JSON. Component conventions are in `plugin/AGENTS.md`.

## Layout

- `src/codex-hook.ts`: the `PostToolUse` hook and its stdin/stdout CLI.
- `src/request-extractor.ts`, `src/apply-patch.ts`, `src/hook-input.ts`: turn tool payloads into check requests. `src/core.ts` re-exports them.
- `src/runner.ts`: finds and spawns the checker binary.

The shared patch parser and binary lookup live in `packages/comment-checker-core`; fix parsing bugs there.

## Constraints

- `apply_patch` extraction must support Codex `tool_input.command`, raw patch text and OMO-compatible metadata. Keep all three covered by tests, along with the `PostToolUse` hook behavior.
- Do not expose an MCP server or MCP tool from this component.

## Commands

- `npm test` (builds, then runs vitest), `npm run check`
- `npm pack --dry-run`: package smoke test
- `node dist/cli.js hook post-tool-use < test/fixtures/post-tool-use.json`: smoke-test the hook
