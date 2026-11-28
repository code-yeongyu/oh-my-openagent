---
name: omo
description: "Reads, explains and safely changes omo's own configuration from a js eval cell: which model each category and agent uses and why, which layer wins, why a session answered from another model, what the compaction and model-fallback settings do, and checked edits that come with a receipt and can be undone. Use when the user asks about omo configuration or omo.json, model routing, categories or agents and their models, a model that changed by itself, fallback, compaction settings, or wants a configuration change made or undone (\"undo that config change\")."
metadata:
  short-description: Read, explain and safely edit omo's configuration
---

# omo

omo's configuration decides which model does which work. It is tuned by hand and easy to break by accident, so this skill reads first, checks every change against the rules past accidents produced, writes only after the user says yes, and always leaves a way back.

Everything goes through the omo SDK that ships with omo, from a js eval cell. The SDK answers only for model routing and the engine's typed compaction and retry settings; it never shows a file's path or contents, and you never open, print or edit a configuration file with a file tool.

## Bind once per cell

```js
const omo = await import("<this skill's directory>/scripts/sdk/index.ts")
const sdk = omo.loadOmoSdk(await import(`${env("OMO_SDK_ROOT")}/sdk.js`), env())
```

Use the directory you read this file from. `OMO_SDK_ROOT` is set only inside an omo session; outside one there is no SDK to reach, so say so instead of retrying. Every call answers `{ kind: "ok", value }` or `{ kind: "error", error: { code, message, next_action } }` and never throws.

## Where to read next

| The user wants | Read |
|---|---|
| What is configured, which model a category or agent uses, which layer wins, or why a setting seems to do nothing | [references/status-and-explain.md](references/status-and-explain.md) |
| A change made or undone, or you got `policy_blocked`, `changed_since_edit` or another refusal from a write | [references/edits.md](references/edits.md) |
| Why a change is refused or warned about, or what not to do with models | [references/policy.md](references/policy.md) |
| Why a session answered from another model, or how to keep a session on its model | [references/model-fallback.md](references/model-fallback.md) |
| Anything about compaction: turning it off, background summaries, idle compaction | [references/compaction.md](references/compaction.md) |
| A setting of the OmO desktop app | [references/desktop-settings.md](references/desktop-settings.md) |
| Another device, every machine, threads on other devices, adding a machine | Read the omo-relay skill |

## What the SDK will not show or change

It answers for these paths only: `categories.<builtin category>.<key>` and `agents.<builtin agent>.<key>` with the key `model`, `models`, `fallback_models`, `variant` or `reasoning`, and the engine's typed `compaction.*` and `retry.*` settings under the prefix `engine:`. Any other key, a category or agent the user defined, providers, URLs, headers, credentials and the rest answer `path_not_allowed`; a value that does not look like a model id is withheld. Tell the user plainly that the SDK does not handle that key and that they change it by hand in their editor. Do not open the file for them.

## Rules that hold everywhere

- **Check before every edit.** Show the user every finding and the exact change, and write only after they say yes. A question about configuration is answered by reading; it is never a reason to write.
- **Never re-route because a provider ran out of quota.** Report the swap and wait. A substitute model in one session is not a reason to change which model a category or agent uses.
- **One category or agent per edit.** Each gets its own check, its own yes and its own receipt, so each can be compared and undone alone.
- **Hand the receipt to the user.** Every write answers a receipt; give it to them whole. It is the only way back to the exact file they had.
- **Acknowledge only what the user accepted.** A blocking rule is passed by name, and only after the user has seen it in this conversation.
- **Branch on `code`, then do what `next_action` says.** The message is for people; the code is the contract.
