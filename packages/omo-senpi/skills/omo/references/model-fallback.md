# A model that changed by itself

Two layers can put work on another model, and they are not the same thing:

- **The engine's retry fallback.** When the session's model fails with a rate limit, an overload or a spent quota, the engine steps to the next model in that model's fallback chain, in the middle of the session. This is what "my session answered from another model" almost always is.
- **omo's routing.** A category or agent resolves to a model when a task starts. It never changes a running session.

Start with the session's record, not with the configuration.

## See what happened

```js
const swaps = await sdk.config.modelSwaps()               // the calling session
const other = await sdk.config.modelSwaps({ session })    // another one, by record path or id
```

The value holds `launchModel`, `currentModel`, `turnsPerModel`, `fallbackWindowOpen` and `swaps`. Each swap is `{ time, reason, from, to }`: `reason` is `"fallback"` (stepped down) or `"fallback-revert"` (went back). Report every swap with its `from`, `to` and `time`. A model id that does not look like one answers `null`.

`fallbackWindowOpen: true` means the last change was a fallback that has not been reverted: the session runs on a substitute right now.

A session with no record answers `session_not_found`, and so does a record path outside the engine's sessions directory. Say so; do not guess from the configuration.

## The three settings

Engine keys, read with `status` (`engine.retry`) or `explain` on the `engine:` path. Defaults as the SDK states them for engine 2026.11.19-5, and re-read at the installed engine 2026.11.29-4, where they are the same.

| Key | Default | What it does |
|---|---|---|
| `retry.modelFallback` | `true` | Lets a failing model step through its fallback chain. `false` keeps every session on its model: a failure is reported instead of answered by another model. |
| `retry.fallbackChains` | chains for `claude-fable-5`, `-5-1` and `-5-2` (to `claude-opus-5-5`, then `claude-opus-5`) and for `claude-opus-5-5` (to `claude-fable-5-2:medium`, then `kimi-k3.1-pro:max`) | For one model, the ordered models to step to. A configured key replaces that one chain, an empty list removes it, and the other shipped chains stay. A project's map replaces the global map whole. |
| `retry.fallbackRevertPolicy` | `"cooldown-expiry"` | When the session goes back to its own model: when the failing model's cooldown ends, or `"never"`. |

`explain({ path: "engine:retry.fallbackChains.<model>" })` shows where one model would step to, with the shipped chain as `default`.

## Keeping a session on its model

Say which of these the user is choosing:

1. **One session only.** Whoever opens a session can hand it its own fallback policy, which replaces the settings files for that session alone and writes nothing; a task child gets its policy this way. A running session cannot give this to itself.
2. **This project.** An edit of `engine:retry.modelFallback` to `false`, or of that model's chain to `[]`, in `engine_project`.
3. **Every project.** The same edit in `engine_global`.

The two edits write a file, so they go through the check and the receipt like any other edit ([edits.md](edits.md)). Say what turning fallback off costs: when the model is out of quota, the session stops and reports it instead of continuing on another model.

## What not to do

A swap caused by a spent quota is not a reason to change routing. While `fallbackWindowOpen` is `true`, a routing edit trips `quota_swap`, which blocks. Report the swap and wait for the user: rewriting which model a category uses does not undo a swap, and stays wrong after the quota returns.
