# ultrawork: prompt trigger, directive and agent roles

A `UserPromptSubmit` hook that activates ultrawork mode, plus the bundled Codex agent roles and the `ulw-plan` skill. Component conventions are in `plugin/AGENTS.md`.

## Layout

- `src/codex-hook.ts`: trigger detection. It matches `ultrawork` or `ulw` anywhere, except `ulw-plan` and `ulw-research`. It stays silent on context-pressure transcripts and when the directive is already in the transcript.
- `src/skill-pointer.ts`: the injected text, a pointer to the bundled `ultrawork` skill. It must stay under 4096 bytes because Codex App truncates large hook output. When the skills tree is missing, the hook injects the full directive instead.
- `src/directive-content.ts`: generated and committed.
- `agents/*.toml`: Codex agent roles.
- `skills/ulw-plan/`: the Codex edition of the skill. It wins over `packages/shared-skills/skills/ulw-plan/` in skill sync and differs from it on purpose; carry shared changes over by hand.

## Constraints

- Never let the hook block a turn: the hook exit code is always 0. Never make a network call from the hook.
- The canonical directive is `packages/prompts-core/prompts/ultrawork/codex.md`. After editing it, run `scripts/sync-directive.mjs`, which writes `src/directive-content.ts` and `../ulw-loop/directive.md`. Do not edit either by hand, and do not read prompts-core from disk at runtime.
- When editing the canonical directive, apply the `prompt-engineering` skill's entropy gate: every edit must reduce uncertainty per token. Re-measure the character count before committing.
- Keep the pointer text identical to `../ulw-loop/src/ultrawork-skill-pointer.ts`. `plugin/test/ultrawork-skill-pointer.test.mjs` compares the two outputs.
- Keep agent role prompts concise and model-specific; measure their length when changing them.
- Adding or renaming an agent role also means updating `LAZYCODEX_SPAWN_ROLES` in `../ulw-loop/src/spawn-role-guard.ts`, or the spawn guard denies it. A model or effort change needs a step in `packages/omo-codex/src/install/managed-agent-reasoning-defaults.ts`.
- Agent TOMLs are linked into `CODEX_HOME/agents/` by both the installer and the bootstrap `SessionStart` worker, through `packages/omo-codex/src/install/link-cached-plugin-agents.ts`.

## Commands

```bash
npm run build   # sync-directive, then bundle dist/cli.js
npm test        # vitest once; does not build first
npm run check

# smoke test after a build: must print 1
echo '{"hook_event_name":"UserPromptSubmit","prompt":"refactor ulw_helper.ts"}' | node dist/cli.js hook user-prompt-submit | grep -c '<ultrawork-mode>'
```
