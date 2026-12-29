# Ralph loop (retired)

`goal/` replaced this hook. No composer creates it, and the `/ralph-loop`, `/ulw-loop` and `/cancel-ralph` builtin commands no longer exist. Put new loop behavior in [`../goal/`](../goal/AGENTS.md).

The directory cannot simply be deleted:

- `src/cli/run/continuation-state.ts` calls `readState` from `storage.ts` to detect an active loop left in `.omo/ralph-loop.local.md`.
- `src/hooks/index.ts` still exports `createRalphLoopHook`.
- Users' `ralph_loop` config is migrated to `goal` in `src/config/validate.ts`. That migration does not depend on this directory.

If you do have to change it: `ralph-loop-hook.ts` is the factory, `loop-state-controller.ts` owns the state, and the `event-handler-*.ts` files drive the loop. The state file is Markdown with YAML frontmatter and the prompt as its body. The loop ends when the agent emits `<promise>DONE</promise>`; ultrawork loops then need a separate `VERIFIED` result.
