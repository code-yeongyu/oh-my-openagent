# ulw-loop: durable goal loop CLI and hooks

The goal, evidence and quality-gate CLI, plus the Codex hooks that guard it. Component conventions are in `plugin/AGENTS.md`. omo-senpi stages the same bundle, so a change here also affects Senpi.

## Naming

- State lives under `.omo/ulw-loop/`. Component-specific environment variables use the `OMO_ULW_LOOP_*` prefix.
- Document commands as `omo-agent-toolkit ulw-loop <subcommand>`. Do not use any alternate legacy CLI alias.

## Layout

- `src/cli.ts`, `src/cli-commands.ts`, `src/cli-subcommands.ts`: entry, dispatch and subcommands.
- `src/plan-io.ts`: plan and ledger API with `withUlwLoopMutationLock`. Make every plan change inside that lock. `src/plan-commit.ts` writes the revision log, whose atomic link is the only commit point; the plan and ledger files are derived from it.
- `src/checkpoint*.ts`, `src/quality-gate*.ts`, `src/steering*.ts`: state transitions. `quality-gate-aggregate.ts` collects every gate defect into one error.
- `src/codex-hook.ts`: prompt steering and the `create_goal` budget guard.
- `src/spawn-guard.ts`, `src/spawn-role-guard.ts`: subagent role, budget and artifact checks. The role list must match the agent TOMLs in `../ultrawork/agents/`.
- `src/stop-resume-hook.ts`: resumes a run after Stop, unless ulw-execute-continuation will handle it.
- `src/surface.ts`: selects reviewer identities for `lazycodex` (default) or `omo-senpi`, from `OMO_AGENT_TOOLKIT_SURFACE` or a staged `surface.json`.
- `src/evidence-retention.ts`: the evidence sweep, also imported by ulw-execute-continuation.
- `src/sdk.ts`, `src/sdk/`: the programmatic API.

## Constraints

- `directive.md` is generated from `packages/prompts-core/prompts/ultrawork/codex.md` by `../ultrawork/scripts/sync-directive.mjs` and committed, because this package is published without a prompts-core dependency. Do not hand-edit it or inline it into TypeScript. `test/ultrawork-directive.test.ts` pins the bytes.
- Keep `src/ultrawork-skill-pointer.ts` output identical to ultrawork's pointer.
- Only the standalone `hooks/hooks.json` passes `--with-ultrawork`. The aggregate hook must not, or ultrawork is injected twice.
- The spawn guard denies when it cannot validate a payload or take the state lock. Keep it failing closed.
- Keep each `src/` file under 250 pure lines and split by responsibility before reaching that. No default exports, except in `vitest.config.ts`. Keep fixtures in `test/fixtures/`.

## Commands

- `npm test`; focused: `bunx vitest run test/<file>.test.ts`
- `npm run check`
- Keep these scripts on npm, because `ci.yml` runs them as `npm --prefix <component> run check`.
