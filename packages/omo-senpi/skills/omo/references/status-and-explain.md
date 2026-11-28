# Status and explain

Read before you answer, and read before you edit. Both calls only read.

## The whole picture: `status`

```js
const s = await sdk.config.status()
if (s.kind === "error") { print(`${s.error.code}: ${s.error.next_action}`); return }
const { files, diagnostics, routing, engine } = s.value
```

| Field | What it holds |
|---|---|
| `files` | Each omo configuration layer the loader looked for: `{ scope: "user" \| "project", exists, loaded }`. A file with `exists: true` and `loaded: false` was found and rejected. No path is given. |
| `diagnostics` | What the loader complained about, as `{ kind, count }`. Report these first: a rejected file explains most "my setting does nothing" questions. The text of each problem is not in the answer; the user reads it in their own editor or in omo's doctor report. |
| `routing.categories`, `routing.agents` | One entry per builtin category and agent: `{ name, source: "user" \| "builtin", chain }`. `source: "builtin"` means the user's files say nothing about it and the shipped chain applies. `value_withheld: true` means a rung in the chain did not look like a model id and was left out. |
| `engine` | The engine's compaction and retry settings as they resolve, and `readAtEngineVersion`: see [compaction.md](compaction.md) and [model-fallback.md](model-fallback.md). A fallback chain whose ids do not look like model ids is left out. |

A category or agent the user defined is not listed: its name comes from their file, and the SDK does not repeat a file's key names.

## One key: `explain`

```js
await sdk.config.explain({ path: "categories.quick.model" })
await sdk.config.explain({ path: "engine:compaction.enabled" })
await sdk.config.explain({ path: "engine:retry.fallbackChains.claude-opus-5-5" })
// { path, set, value | value_withheld, source, default?, layers: [{ scope, set, value | value_withheld }] }
```

- `source` names the layer that decides: `"project"`, `"user"`, `"global"`, `"default"` or `"unset"`.
- `layers` lists each existing file's value for the key, lowest precedence first. Use it to answer "I set it and nothing changed": a higher layer holds another value.
- `default` is the engine's own default, for the engine keys that have one.
- `value_withheld: true` means the key is set but its value does not have the shape the key takes (a model id, a token, a number). The SDK will not show it; tell the user it is set to something unexpected and that they can read it in their own editor.

A path outside the allowlist answers `path_not_allowed`, with the allowed path shapes in `details.allowed`. Offer the nearest allowed path when one fits; otherwise say the SDK does not handle that key.

## Which layer wins

| Settings | Order |
|---|---|
| omo's configuration (routing) | The project's file wins over the user's, key by key. The project layer is the nearest `.omo/` between the working directory and home. |
| The engine's settings | The project's settings file wins over the global one, key by key. The `retry.fallbackChains` map is replaced whole by whichever layer sets it. |

The project is the directory the SDK was created in. To read another project, create the SDK there: `omo.loadOmoSdk(sdkModule, env(), "/path/to/project")`.

## Two harnesses, two sets of chains

The shipped category chains differ by harness. `routing` reports the chains of the native harness this session runs on. The OpenCode edition ships its own chains for the same category names, with its own provider ids and thinking levels, so:

- Do not copy a chain from one harness into the other's configuration.
- When the user compares what `quick` uses in the two, say that the same name resolves through a different shipped chain in each, and report the native one from `status`.

## Reporting

Say what you read, not what you expect. Name the deciding layer by scope, never by path, and put loader diagnostics first. If `status` and the user's description disagree, the description is about another project, another machine, or a setting of the desktop app ([desktop-settings.md](desktop-settings.md)).
