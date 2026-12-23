# tools/task: the `task` tool

Spawns one child, or a `tasks:[...]` batch, routed by category or agent. A synchronous batch aggregates every child's result; a background batch returns item ids and queue positions. The plan gate's rules are in [`src/agents/AGENTS.md`](../../agents/AGENTS.md).

## Anatomy

| Path | Purpose |
|------|---------|
| `params.ts` | TypeBox `TaskToolParams`. Prompts must be in English; exactly one of `prompt` and `tasks` is set. |
| `argument-normalization.ts` | Batch item inheritance from top-level params; empty provider padding normalized before validation; item-level `run_in_background` mirrors survive. |
| `validation.ts` | `validateTaskTarget`, `resolveSpawnItems`, `validateBatchShape`, `resolveRunInBackground`, and their error codes. `agent_with_model` means a builtin agent was given a call-site model. |
| `categories.ts` / `description.ts` | Category/agent discovery and prompt description builders (plan-gated names get their own line). |
| `execute.ts` | Entry: shape validation -> item resolution -> single/batch dispatch. |
| `execute-single.ts` / `execute-batch.ts` / `execute-spec.ts` | Single spawn, batch aggregation (start/error/background/foreground), start-spec construction. |
| `batch-item-details.ts` / `batch-progress.ts` | Per-item result details for batches; throttled per-child progress partials for a foreground batch (one status row per child). |
| `invocation-gate.ts` | Plan-gate check before `manager.start`. A single spawn answers `denied`; a batch item fails as `plan_unresolved` / `invalid_target`. |
| `plan-review-contract.ts` | Replaces the `plan-reviewer` prompt with one canonical sentence naming exactly one `.omo/plans/*.md` path. |
| `kernel-tools.ts` | Resolves the `tools` grant once for the whole call; one item that cannot take it denies the batch before any child starts. |
| `skills.ts` / `checked-project-skills.ts` / `skill-result.ts` | Skill loading and prepending, link-checked project skills, skill summaries. |
| `renderers.ts` / `call-renderer.ts` / `start-presentation.ts` / `result-details.ts` | Result rendering and details; package subpath `./task-renderers` points at `renderers.ts`. |
| `types.ts` | Contract hub: `TaskToolContext`, `TaskAncestry`, `TaskToolDeps`, `ResolvedSpawnItem`, `TaskToolDetails`. |

## Conventions

- Runtime seams are injected through `TaskToolDeps` and `TaskToolContext`; tests use `__fixtures__/task-tool-fakes.ts`.
- Every effective spawn has exactly one target after batch inheritance; an effective category item carries no own or inherited model.
- `run_in_background` is batch-wide: the top-level value and every item-level mirror must agree (`resolveRunInBackground`); agreement is hoisted, disagreement is `invalid_arguments`.
- Validation hard-fails invalid targets with the fix named in the message; fields are never silently ignored.

## Anti-patterns

- Never accept `category` together with `subagent_type`, or `category` together with `model`. A call-site model would bypass the user's `categories.<name>.models` routing.
- Never add a per-call batch size cap, in the schema or in execution. `TaskConcurrency` limits admission and queues the rest.
- Every new spawn path must consult the invocation gate, as the single and batch paths do.

## QA

```sh
bun test packages/senpi-task/src/tools/task
```

Parent: [`../../../AGENTS.md`](../../../AGENTS.md).
