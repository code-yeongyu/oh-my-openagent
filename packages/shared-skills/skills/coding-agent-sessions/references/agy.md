# agy (Antigravity CLI) Sessions

Source id `agy` (alias `antigravity`). Store: `~/.gemini/antigravity-cli/`; pass another copy with `root`.

| File | Holds |
|---|---|
| `conversation_summaries.db` | The catalog, one row per conversation: `conversation_id`, `title`, `step_count`, `last_modified_time`, `workspace_uris` (JSON list of `file://` URIs), `agent_name`, `parent_conversation_id`. `conversation_parents(conversation_id, parent_id)` holds parent links too. Opened read-only. |
| `brain/<id>/.system_generated/logs/transcript_full.jsonl` | The steps: `step_index`, `source`, `type`, `status`, `created_at`, `content`. A step with `type: "USER_INPUT"` is a user prompt. `transcript.jsonl` is the shorter variant. |
| `conversations/<id>.db` | Protobuf blobs; not read. |

Rows: `id` = conversation id, `path` = the transcript (the catalog when there is none), `cwd` from the first workspace URI, `created_at` from the first step, `updated_at` = the catalog's `last_modified_time` as stored, `usage.step_count`. A conversation present only under `brain/` is still listed.

Threads started through the omo-harness skill with `harness: "agy"` or `"agy-acp"` also appear as `omo-harness` rows whose `links` point here.

```js
await cas.sessions.list({ source: ["agy"], since: "7d", limit: 10 })
await cas.transcript.read({ source: ["agy"], session: "<conversation id>", maxBytes: 8192 })
```
