# `task` delegation tool

`tools.ts` is the entry point. It prepares the arguments, loads skill content, resolves the agent and model, then runs one of the executors re-exported by `executor.ts`. Harness-neutral model selection and retry guidance live in `packages/delegate-core/`.

## Execution paths

| Path | When | Files |
|------|------|-------|
| Background | `run_in_background=true` | `background-task.ts` |
| Sync | `run_in_background` is false or omitted | `sync-task.ts`, `sync-task-runner.ts` and the `sync-session-*`, `sync-prompt-sender.ts`, `sync-result-fetcher.ts` steps |
| Continuation | `task_id` is a session ID (`ses_...`) | `background-continuation.ts`, `sync-continuation.ts` |
| Unstable agent | explicit sync call to a category marked unstable | `unstable-agent-task.ts` |

The unstable path runs the work in the background and monitors it from the sync call. A category is unstable when `is_unstable_agent` is set; without that setting, the model name decides (`category-resolver.ts`).

## Argument rules (`tool-argument-preparation.ts`)

- `category` always runs `sisyphus-junior`, even if `subagent_type` is also given.
- Omitted `load_skills` means `[]`, but an explicit `null` is an error.
- A `task_id` that is not a session ID is ignored and the call becomes a new delegation (#4119).
- Coordinator agents cannot be targets, and plan-family agents cannot delegate to each other (`subagent-request-preflight.ts`).

## Model resolution

1. User categories override and extend the built-in ones. Retired category names resolve through `canonicalCategoryName`, unless the user defines a category with that name.
2. For categories the model comes from the category's own model, then the `sisyphus-junior` model, then the built-in default and its fallback chain.
3. `deep` is gated: without a user model or fallback list it accepts only the current GPT Astra model or a newer member of that family, and otherwise returns an error (#14155). Do not add a broader fallback.
4. `gateDelegatedRoute` applies `task.allowedProviders` to every new route, including fallbacks. Any new route must pass through it (#10378).
5. Agents, categories and allowed providers are read from config again on each call.

## Sync session cleanup

After a sync task, `sync-task.ts` adds the child to `handedBackSyncSessions`, aborts it and schedules its deletion. `todo-continuation-enforcer` relies on that set. Without it, a finished child with open todos would resume while the parent has already moved on.

Tests shorten the waits in `timing.ts` with `__setTimingConfig` and must call `__resetTimingConfig` afterwards.
