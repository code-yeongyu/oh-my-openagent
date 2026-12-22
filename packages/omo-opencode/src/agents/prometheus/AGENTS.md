# src/agents/prometheus/ - Strategic Planner

Prometheus is the interview-mode planner. `system-prompt.ts` loads one role prompt, [`packages/prompts-core/prompts/prometheus/default.md`](../../../../prompts-core/prompts/prometheus/default.md), and places it after the Native model core. The agent config is built in [`prometheus-agent-config-builder.ts`](../../plugin-handlers/prometheus-agent-config-builder.ts).

## Where edits belong

- Role prompt: `default.md`. The role is the same for every model; only the Native core changes with it. Do not add model-specific markdown files, copied prompt bodies or adapter-side routing.
- Planning workflow (exploration, intent routing, approval gate, plan scaffold, review): the [`ulw-plan`](../../../../shared-skills/skills/ulw-plan/SKILL.md) skill and its references. The prompt requires Prometheus to load that skill as its first action, so do not restate the workflow in the prompt.

## Constraints

- Prometheus may create or edit only `.md` files inside the project's `.omo/`. The `prometheus-md-only` hook checks the physical path, including `apply_patch` bodies and symlinks. `tool-config-handler.ts` denies `bash`.
- It never implements, and neither does any subagent it spawns. Execution starts only when the user runs `/ulw-execute`.
- It must explore the codebase before planning.
- Plans are saved to `.omo/plans/` and drafts to `.omo/drafts/`.
- A plan must not contain acceptance criteria that require the user to test manually.
