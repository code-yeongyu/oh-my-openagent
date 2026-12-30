# agy (Antigravity CLI) Sessions

Source id `agy` (alias `antigravity`). Store: `~/.gemini/antigravity-cli/`; pass another copy with `root`.

| File | Holds |
|---|---|
| `conversation_summaries.db` | The catalog, one row per conversation: `conversation_id`, `title`, `step_count`, `last_modified_time`, `workspace_uris` (JSON list of `file://` URIs), `agent_name`, `parent_conversation_id`. `conversation_parents(conversation_id, parent_id)` holds parent links too. Opened read-only. |
| `brain/<id>/.system_generated/logs/transcript_full.jsonl` | The steps: `step_index`, `source`, `type`, `status`, `created_at`, `content`. A step with `type: "USER_INPUT"` is a user prompt. `transcript.jsonl` is the shorter variant. |
| `conversations/<id>.db` | Fallback when neither brain JSONL exists. Read-only SQLite `steps(idx, step_type, step_payload)`, with protobuf step payloads ordered by `idx`. |
| `conversations/<id>.pb` | Not read. These standalone files are not the SQLite step store; do not treat them as unencrypted protobuf or try to recover keys. |

Catalog-backed rows use `id` = conversation id, `path` = the brain transcript, otherwise the conversation DB, otherwise the catalog; `cwd` from the first workspace URI, `created_at` from the first available step timestamp (falling back to catalog metadata), `updated_at` = the catalog's `last_modified_time` as stored, and `usage.step_count`. Conversations present only under `brain/` or `conversations/*.db` share one 2,000-path discovery cap and are listed without catalog usage or workspace metadata. Their creation time uses the first available step timestamp, falling back to file mtime; update time uses file mtime. The default root remains the CLI store; the desktop `~/.gemini/antigravity/` store is not automatically scanned.

## SQLite protobuf fallback

The field numbers below are **observed**, not an official Antigravity protobuf schema. This is a text projection, not a lossless replacement for the brain transcript. It does not recursively scrape arbitrary printable strings, decode media, decrypt opaque fields, or reconstruct token usage, source/status metadata or tool-specific structured results.

- Envelope: type `1`, metadata `5`, creation timestamp `5.1` (seconds `1`, nanos `2`).
- `USER_INPUT` (`14`): body `19`, text `2`, otherwise repeated text parts `3.1`.
- `PLANNER_RESPONSE` (`15`): body `20`, content `1`, thinking `3`, tool calls `7` (name `2`, JSON args `3`).
- `GENERIC` (`132`): body `140`, repeated output text `1.2`.
- `SYSTEM_MESSAGE` (`101`): text `114.1`.
- `CHECKPOINT` (`23`): visible text `30.5`, followed by repeated text `30.30.1`.

`sessions.list` and `sessions.search` use the decoded user prompts; `sessions.get` returns the projected steps. A malformed payload, mismatching envelope, duplicate singular field, invalid UTF-8, unsupported wire type or unknown step type makes the DB unavailable; `sessions.get` and `transcript.read` return `transcript_unavailable`. Known repeated text and checkpoint parts are joined with newlines; tool calls remain an array. When both direct and repeated user text are present, they must agree; matching observed duplicates are emitted once and conflicting values refuse projection. No partial guessed transcript is returned. Catalog rows remain discoverable even when their body cannot be read. Catalog IDs containing path separators are not used to find transcripts outside the store.

For a DB, `transcript.read` applies `maxBytes` to complete events in a JSONL projection of the steps. It decodes steps one at a time from the requested end and stops at the first one that does not fit. `byte`, `range` and `file_bytes` describe that projection, **not SQLite file offsets**. A slice cut by `maxBytes` (`truncated: true`) never learns the projection's size: `file_bytes` is `null`, and a cut tail counts its offsets back from the end (`end_byte` is `0`, the others are negative). A head slice, or one that holds the whole conversation, counts from the start. As with JSONL, a malformed step outside the slice goes unnoticed; one that is reached refuses the read. No projection or cache is written. SQLite uses the shared read-only helper, including its temporary-copy handling for WAL-mode stores without `-shm`. Sidecars are located beside the canonical DB target, including when the input is a symlink. If a checkpointed copy has no nonempty WAL, only that private copy is opened as immutable. Changes to the source DB/WAL identity, size or nanosecond modification/change times during the private copy or read refuse the result rather than return a potentially mixed snapshot.

Threads started through the omo-harness skill with `harness: "agy"` or `"agy-acp"` also appear as `omo-harness` rows whose `links` point here.

```js
await cas.sessions.list({ source: ["agy"], since: "7d", limit: 10 })
await cas.transcript.read({ path: "<row path>", maxBytes: 8192 })
```
