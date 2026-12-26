# src/agents/ - Agent Definitions

The built-in agent names are in [`BuiltinAgentNameSchema`](../config/schema/agent-names.ts). `builtin-agents.ts` registers all of them through `agentSources` except Prometheus, which [`prometheus-agent-config-builder.ts`](../plugin-handlers/prometheus-agent-config-builder.ts) builds during agent config loading.

## Where to look

| Task | Location |
|------|----------|
| Default model and fallback chain of an agent | `packages/model-core/src/agent-model-requirements.ts`; family names resolve through `latest-models.ts` beside it |
| Register, skip or override an agent | [`builtin-agents/`](builtin-agents/AGENTS.md) |
| Model-specific system core and refusal rule | `native-model-prompt.ts`, `native-prompt-frame.ts`, `refusal-rule.ts` |
| Role prompt sections (delegation, tools, skills) | `dynamic-agent-prompt-builder.ts` and the `dynamic-agent-*` files |
| Sisyphus role, config and per-request rebuild | `sisyphus/default.ts`, `sisyphus-agent-factory.ts`, `sisyphus-agent-config.ts`, `sisyphus-runtime-prompt-reconciler.ts` |
| Atlas and Prometheus role markdown | `packages/prompts-core/prompts/` |

## Prompts

- The model-specific core comes from `@code-yeongyu/senpi/prompt-presets` through `native-model-prompt.ts`. Do not add copies of Native model bodies here. `per-agent-prompt-parity.test.ts` compares the rendered prompts with Native.
- A prompt is a framed Native core followed by the OpenCode role. On every request `plugin/system-transform.ts` rebuilds the frame for the model actually selected and leaves the role and user appends in place. Sisyphus has a model-specific role, so its whole prompt is rebuilt.
- Explore and multimodal-looker keep their own prompts without a Native core.
- `createBuiltinAgents` runs inside the config handler. Do not call OpenCode client APIs from it: that deadlocks startup (#1301).

## Modes and temperature

- Sisyphus, hephaestus, atlas and prometheus are `primary`; the rest are `subagent`. `all` exists only for OpenCode compatibility.
- Sisyphus, atlas and prometheus take the model selected in the UI unless the user configured one. Hephaestus and the subagents resolve from their own fallback chains.
- Each factory carries a static `mode`, because registration reads it before creating the agent.
- Temperature is opt-in. Leave it unset for sisyphus, hephaestus and prometheus so that the selected model's default applies.
- Use `buildClaudeThinkingConfig` for Claude thinking. Opus 4.7 and later, Fable and Mythos reject `thinking.type: "enabled"`, so it returns nothing for them (#4614).

## Tool permissions

Permissions come from three places, and a change usually has to agree with all of them:

1. The agent factory, through `createAgentToolRestrictions` or `createAgentToolAllowlist`.
2. [`tool-config-handler.ts`](../plugin-handlers/tool-config-handler.ts), which sets per-agent `task`, `teammate`, `question` and `call_omo_agent` permissions at config time.
3. [`agent-tool-restrictions.ts`](../shared/agent-tool-restrictions.ts), which supplies the `tools` map for `session.prompt` calls and denies `team_*` tools to delegated subagents.

- Oracle, explore, metis and momus cannot write, edit or apply patches. Multimodal-looker can only `read`.
- Prometheus can write only `.md` files inside `.omo/`. The `prometheus-md-only` hook enforces this by path, and `bash` is denied.
- Sisyphus-junior cannot call `task`, but it can call `call_omo_agent` for research.

Team membership is a separate registry: see [`team-mode/AGENTS.md`](../features/team-mode/AGENTS.md).

## Order

The default order is sisyphus, hephaestus, prometheus, atlas, then the rest alphabetically. Read [`plugin-handlers/AGENTS.md`](../plugin-handlers/AGENTS.md) before changing anything that affects agent order or agent names.
