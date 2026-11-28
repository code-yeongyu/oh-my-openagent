# The rules, and the accident behind each

Model routing is tuned by hand, took a long time to tune, and gets rewritten by accident: across 70 saved copies of one user's configuration over three months, the `quick` category changed 26 times, `unspecified-low` 24, the explore agent 24 and `deep-low` 12, mostly by agents that meant well. Each rule below exists because of one of those accidents.

`check` enforces them. It never writes; it reads the files as they are, or as a set of edits would leave them:

```js
const now = await sdk.config.check()
const preview = await sdk.config.check({
  edits: [{ path: "categories.deep-low.model", value: "openai/gpt-5.5", scope: "project" }],
})
// { kind: "ok", value: { findings: [{ rule, severity, path, message, next_action, details? }] } }
```

A `block` finding stops the write until the user has seen it and accepted that rule by name. A `warn` finding does not stop the write, and the user still sees it before they answer.

## Rules that block

| Rule | The accident | Do instead |
|---|---|---|
| `quota_swap` | A provider ran out of quota, the session stepped to another model, and an agent "fixed" it by re-routing categories to whatever still answered. The routing stayed wrong after the quota came back. | Report the swap ([model-fallback.md](model-fallback.md)) and wait. Change no routing while the session runs on a substitute. |
| `curated_agent_model` | A model was set on `explore`, `librarian`, `plan-consultant` or `plan-reviewer`. These agents run on chains chosen for what they do; one substituted model makes every search or review slower, costlier or worse. | Leave their `model` and `models` alone. If the user insists, show the finding and let them accept it. |
| `deep_low_changed` | The routing of `deep-low` was changed. It is the default deep lane, so one edit moves most delegated deep work. | Ask what the user wants to achieve; another category is usually the answer. |
| `bulk_routing_rewrite` | Every category or agent was rewritten in one edit, usually to "use model X everywhere". Nothing could be compared with what was there before, or put back piece by piece. | One category or agent per edit. Three or more in one edit set is blocked. |
| `unspecified_openai` | A GPT or OpenAI-provider model was named on `unspecified-low` or `unspecified-high`. Those lanes are tuned for other models. | Remove the OpenAI model and keep the category's shipped chain. |
| `speculative_compaction` | A compaction key was changed without knowing what it does: sessions kept spending tokens on background summaries, or stopped summarizing. | Read [compaction.md](compaction.md) first, then show the finding. |

## Rules that warn

| Rule | What it tells the user |
|---|---|
| `deep_family` | `deep-low` or `deep-high` routes to a model that is neither GPT nor DeepSeek. Allowed and discouraged: the deep lanes are tuned for those two families. |
| `compaction_off_still_summarizes` | `compaction.enabled` is `false` while background summaries are still on. See [compaction.md](compaction.md). |
| `speculative_fraction_no_effect` | The edit sets `compaction.speculativeFraction`, which changes nothing. |
| `engine_fallback` | Reported only when nothing is being edited: model fallback is on and the session's current model has a fallback chain, so a quota or overload answer will swap it. `details` holds the model and its chain. |

The rules watch `model`, `models`, `fallback_models`, `variant` and `reasoning`. An edit that sets the value a file already holds trips nothing.

## When the user insists

The rules protect the user from accidents, not from their own decision. When a finding blocks:

1. Show the finding: its `message` and its `next_action`.
2. Say what you would do instead.
3. If the user still wants the edit, make it with that rule's name in `acknowledge`, and nothing else.

Never acknowledge a rule the user has not seen in this conversation, and never acknowledge on your own to get an edit through.

## The same rule at the task tool

The task tool refuses a model passed with a builtin agent (`agent_with_model`) and a model passed with a category (`category_with_model`). Both mean what the rules above mean: the call site does not choose the model; the configuration does. Remove the model from the call. Do not work around the refusal by spawning a different agent with that model, and do not "fix" it by editing the agent's routing.
