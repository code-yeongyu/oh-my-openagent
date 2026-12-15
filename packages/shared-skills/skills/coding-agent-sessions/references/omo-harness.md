# omo-harness Threads

Source id `omo-harness` (aliases `harness`, `fap-drivers`): every thread the fap-drivers skill (formerly omo-harness) started, whatever ran it: `agy`, `agy-acp`, `claude` (Agent SDK, print, terminal), `codex` (app-server, app-server-own, exec, terminal), `omp`, `omo`, `omo-compatible`.

Store: `$FAP_DRIVERS_STATE`, `$OMO_HARNESS_STATE`, `~/.local/state/fap-drivers`, `~/.local/state/omo-harness` and the older `~/.local/state/omo-agy`, all read. A folder reached twice (the old path left as a symlink to `fap-drivers`, or a variable naming a default) is scanned once, and a thread is one row. Each thread is a folder:

```
threads/<thread id>/
  thread.json        thread, name, harness, surface, cwd, model, created_at, updated_at, parent_thread, origin
  session.json       the harness's own session: { id, file }
  events.ndjson      turn_started, assistant, tool, thinking, usage, notice, turn_ended
  turns/tNNNN/       request.json (message), result.json (status, response, usage, cost_usd)
```

Rows: `id` = thread id, `path` = `thread.json`, `agent` = `harness/surface` (e.g. `claude/sdk`), `parent_id` = `parent_thread`, prompts from each turn's `request.json`, `usage` = `turn_count` plus token counters and `cost_total` summed over the turns' `result.json`.

`links` names the native session the thread drove (`claude`, `codex`, `oh-my-pi`, `senpi` or `agy`), so the full transcript is one more call away. The native transcript is never copied into the harness row:

```js
const [thread] = (await cas.sessions.list({ source: ["omo-harness"], since: "1d", limit: 5 })).results ?? []
const native = thread?.links?.[0]
if (native?.path) await cas.transcript.read({ path: native.path, maxBytes: 8192 }) // that file only
else if (native) await cas.transcript.read({ source: [native.platform], session: native.id, maxBytes: 8192 })
```

A herdr-core (`hc`) terminal is not a source: it records no session id or transcript, and the agent running inside it is found through its own source (`senpi`, `claude`, `codex`, ...).
