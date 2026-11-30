# Compaction

Compaction is the engine's work, so its keys live in the engine's settings files: the global one, and the project's, which wins key by key. In this SDK an engine key is written `engine:<key>`, for example `engine:compaction.enabled`.

## Which engine these facts were read at

The SDK states its defaults and the two behaviours below as read at engine **2026.11.19-5** (`status().value.engine.readAtEngineVersion`). This page re-read them in the installed engine **2026.11.29-4** (the version omo pins), and every default and both behaviours are the same there. A newer engine may differ: when a finding's `details.installedEngineDiffers` is `true`, say that the behaviour was read at an older engine before you rely on it.

## The keys

| Key | Default | What it does |
|---|---|---|
| `compaction.enabled` | `true` | Compaction at the threshold and at idle. `false` stops both, but not background summaries (below). |
| `compaction.speculativeEnabled` | `true` | Writes the summary in the background shortly before the threshold, so the turn does not stop to write it. |
| `compaction.speculativeFraction` | `0.75` | Nothing (below). |
| `compaction.speculativeCooldownMs` | `30000` | At idle, the shortest time after a background summary finished before one that no longer fits is rebuilt. |
| `compaction.idleCompactionEnabled` | `true` | When a run ends in the terminal or the desktop app, compacts while nobody is waiting. |
| `compaction.reserveTokens` | `16384` | Tokens kept free for the reply. |
| `compaction.keepRecentTokens` | `20000` | Recent tokens kept verbatim through a compaction. |

`status` reports them under `engine.compaction`.

## Three things that surprise people

**Turning compaction off takes two keys.** Background summaries do not read `compaction.enabled` (engine issue senpi#7074): with only `enabled: false`, the session still spends tokens on summaries. To turn compaction off, set both in one edit:

```js
await omo.reviewedEdit(sdk, {
  file: "engine_project",
  edits: [
    { path: "engine:compaction.enabled", value: false },
    { path: "engine:compaction.speculativeEnabled", value: false },
  ],
  acknowledge: ["speculative_compaction"], // only after the user has seen it
})
```

**`speculativeFraction` changes nothing.** The engine always starts the background summary a fixed lead before the threshold (between 8192 and 32768 tokens), so the branch that reads the fraction is never reached (engine issue senpi#7067). Do not offer it as a way to make summaries start earlier or later; no setting does that today.

**Idle compaction needs two keys on.** It runs only when `enabled` and `idleCompactionEnabled` are both `true`. `idleCompactionEnabled: true` under `enabled: false` does nothing.

## What the check says

| Rule | Severity | Trips when |
|---|---|---|
| `speculative_compaction` | block | the edit changes any `compaction.*` key |
| `compaction_off_still_summarizes` | warn | the result has `enabled: false` while `speculativeEnabled` is not `false` |
| `speculative_fraction_no_effect` | warn | the edit sets `speculativeFraction` |

The two warnings carry `details.engineIssue`, `details.readAtEngineVersion` and, when the SDK can tell, `details.installedEngineVersion` and `details.installedEngineDiffers`. Show each finding's `message` and `next_action` as they are.

## Which file

"For this project" is `engine_project`; "everywhere" is `engine_global`. A project value wins over the global one, so a global edit can leave this project unchanged: `explain` on the key shows which layer decides. In the desktop app, the global values are on its Runtime page (Automatic compaction, and under Advanced > Compaction tuning) and are changed there.
