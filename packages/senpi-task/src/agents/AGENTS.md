# agents: builtin agents, model resolution and plan gating

`loadAgents` and `mapOmoConfigAgents` turn agent definitions into task targets. `builtin/` holds the shipped agents.

## Builtin agents

- `explore`, `plan-consultant` and `plan-reviewer` are the curated read-only agents (`CURATED_READONLY_AGENT_NAMES`). They run in-process even if `execution_mode` is overridden.
- They have no shell. In its place `runners/in-process/curated-readonly-bash.ts` gives them `gh_curl`, which allows only validated read-only `gh` and `curl` calls and uses no shell. Do not give these agents a real shell.
- Never name that tool after an engine or provider built-in such as `bash`: the engine's Claude subscription and Cursor adapters would serve the built-in instead, under the built-in's schema (#18356). `bash` in these agents' `tools` or `disallowed_tools`, in settings or in a saved task record, still means `gh_curl`, and its calls stay in the `bash` permission class.
- `omo-native-code-reviewer`, `omo-native-qa-executor` and `omo-native-gate-reviewer` serve the ulw-loop final gate. They may `write`, for their reports, and they resolve their model through ordered `categories` instead of an agent fallback chain.
- Neither group can be a team member; `team/member-validator.ts` rejects both. Delegate to them with `task`.
- `builtin/fallback-chains.ts` mirrors `packages/model-core/src/agent-model-requirements.ts` by hand. omo-senpi's builtin-agent-chain-parity test enforces the match, with the Senpi-only provider differences listed in the file header.

## Model resolution (`resolve-agent.ts`)

- The order is call-site override, the agent's own `model` or `models`, its `categories`, then `AGENT_FALLBACK_CHAINS`. If nothing is available the result is `model_unavailable`; a disabled or unknown agent is `not_found`.
- Every candidate is checked against the registry's authenticated models, because a model without credentials still resolves by name and the child would die on its first call.
- The first category that resolves wins, and later ones extend the runtime fallback list. A category reached this way contributes only its model: its `prompt_append` and `tools` never apply to the agent.

## Plan-gated agents (`invocation-guard.ts`)

`plan-consultant` and `plan-reviewer` can be spawned only when all of these hold in the current session:

- the user explicitly asked for the `ulw-plan` workflow (`hasUserRequested`, raw user input only; a model reading SKILL.md never counts);
- a `.omo/plans/*.md` file was touched, at any root including worktrees;
- `ulw-execute` was never invoked, through any channel.

Keep these properties when changing the gate:

- Forbidden skills are checked first, because a denial after `ulw-execute` is final and must not advertise an unlock.
- The missing-request denial names only steps the user can take. The model must not be able to open the gate itself.
- Session state arrives through the optional `TaskToolDeps.resolveSkillInvocations`. A host that does not wire it gets every gated spawn denied.
- `tools/task/invocation-gate.ts` applies the gate before `manager.start` on both the single and the batch path.
