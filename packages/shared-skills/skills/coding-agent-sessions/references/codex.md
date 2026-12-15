# Codex Sessions

Codex has two useful surfaces:

- `$CODEX_HOME/state_*.sqlite` stores thread metadata.
- `$CODEX_HOME/sessions/**/rollout-*.jsonl` and archived rollout files store event transcripts.

Threads started by Codex app-server, `codex exec` or the Codex TUI (including omo-harness `codex` children) all land in these stores.

```js
await cas.sessions.list({ source: ["codex"], since: "7d", limit: 10 })
await cas.sessions.search({ source: ["codex"], query: ["deploy", "token usage"], since: "30d", limit: 5 })
await cas.transcript.read({ source: ["codex"], session: "<thread id>", maxBytes: 8192 })
await cas.sessions.get({ source: ["codex"], session: ["<thread id>"] }) // children under `subagents`
```

Filters: `since`, `until`, `cwd`, `model`, `root`, `limit` and `includeSubagents`; `root` or `CODEX_HOME` for another store.

## Spawned (subagent) threads

Codex subagent threads are ordinary rows in `threads` with their own rollout files. Two linkage sources:

- `thread_spawn_edges(parent_thread_id, child_thread_id, status)` — authoritative parent→child table.
- `threads.source` — `cli` / `exec` / `vscode` for user-started threads, or JSON for spawned ones:
  - `{"subagent": "review"}`, `{"subagent": "memory_consolidation"}` — built-in side threads.
  - `{"subagent": {"thread_spawn": {"parent_thread_id": "...", "depth": 1, "agent_nickname": "Tesla", "agent_role": "explorer"}}}` — collab/multi-agent spawns (depth can exceed 1: children spawn grandchildren).

`threads` also carries `agent_nickname`, `agent_role`, `model`, `first_user_message`, `tokens_used`. Without the SQLite DB, the same linkage is in each rollout file's first line: `type: "session_meta"` whose `payload` has `id`, `cwd`, `model_provider`, `forked_from_id`, and the same `source.subagent.thread_spawn` object.

Rows map these to `parent_id` and `agent = "nickname (role)"`; `sessions.get` on the parent thread lists children under `subagents`, and on a child thread returns the child's rollout events.
