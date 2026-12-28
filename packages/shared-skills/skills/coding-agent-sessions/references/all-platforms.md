# Cross-Platform Session Search

## Default locations

Search these first, then add user-supplied roots with `root`:

Source ids: `codex`, `claude`, `senpi`, `oh-my-pi`, `gajae-code`, `opencode`, `openclaw`, `droid`, `amp`, `gemini`, `kimi`, `qwen`, `codebuff`, `roo-code`, `kilo-code`, `cline`, `kodu`, `cursor-cli`, `aider`, `kilo-cli`, `hermes`, `goose`, `crush`, `zed`, `kiro`, `aside`, `agy`, `omo-harness`.

| Platform | Unix/macOS | Windows |
|---|---|---|
| Codex | `$CODEX_HOME`, `~/.codex` | `%CODEX_HOME%`, `%USERPROFILE%\.codex` |
| Claude | `~/.claude` | `%USERPROFILE%\.claude`, `%APPDATA%\Claude` |
| OMO / Senpi / pi | `~/.omo/agent`, `~/.senpi/agent`, `~/.pi/agent` | `%USERPROFILE%\.omo\agent`, `%USERPROFILE%\.senpi\agent`, `%USERPROFILE%\.pi\agent` |
| oh-my-pi (`omp`) | `~/.omp/agent`, `~/.omp/profiles/*/agent`, `$XDG_DATA_HOME/omp` | `%USERPROFILE%\.omp\agent` |
| gajae-code (`gjc`) | `~/.gjc/agent`, `~/.gjc/profiles/*/agent`, `$XDG_DATA_HOME/gjc` | `%USERPROFILE%\.gjc\agent` |
| OpenCode | `$OPENCODE_HOME`, `~/.opencode`, `~/.local/share/opencode` | `%OPENCODE_HOME%`, `%APPDATA%\opencode`, `%USERPROFILE%\.opencode` |
| OpenClaw | `~/.openclaw/agents/*/sessions`, `~/.openclaw/session-backups` | pass `--root` |
| Factory Droid | `~/.factory/sessions/*/*.jsonl` | pass `--root` |
| Amp | `~/.local/share/amp/threads/T-*.json` | pass `--root` |
| Gemini / Kimi / Qwen | `~/.gemini/tmp/*/chats`, `~/.kimi/sessions/*/*/wire.jsonl`, `~/.qwen/projects/*/chats` | pass `--root` |
| Codebuff | `~/.config/manicode*/projects/*/chats/*/chat-messages.json` | pass `--root` |
| Roo Code (`roo-code`) / Kilo Code (`kilo-code`) / Cline | VS Code `globalStorage/<extension>/tasks/*` | VS Code `globalStorage\<extension>\tasks\*` |
| Kodu | VS Code `globalStorage/kodu-ai.claude-dev-experimental/db/Azad.db` | VS Code `globalStorage\kodu-ai.claude-dev-experimental\db\Azad.db` |
| Cursor CLI | `~/.cursor/chats/*/*/store.db`, `~/.cursor/prompt_history.json` | `%USERPROFILE%\.cursor\chats` |
| Aider | bounded project roots containing `.aider.chat.history.md`; use `--root` for other repos | pass `--root` |
| Kilo CLI (`kilo-cli`) / Hermes / Goose / Crush / Zed | Known SQLite roots are probed cheaply; unsupported schemas return empty | pass `--root` |
| Kiro | `~/.kiro/sessions/cli/*.json` plus paired `*.jsonl` prompt events | pass `--root` |
| agy (Antigravity CLI) | `~/.gemini/antigravity-cli/conversation_summaries.db` + `brain/<id>/.system_generated/logs/transcript_full.jsonl` (see `agy.md`) | pass `root` |
| omo-harness threads (fap-drivers skill) | `$FAP_DRIVERS_STATE`, `$OMO_HARNESS_STATE`, `~/.local/state/fap-drivers/threads/<id>/`, `~/.local/state/omo-harness/threads/<id>/` (see `omo-harness.md`) | pass `root` |
| Aside (browser agent) | `~/.aside/u/*/sessions/<date>_<id>/messages.jsonl`, joined with the per-user `state.db` `sessions` table (title, parent_id, cwd, model, timestamps). `~/.aside/u/*/agents/*/sessions/` is a hardlink mirror of `sessions/` and is intentionally not scanned | pass `--root` |

## Excluded usage-only sources

Do not add these as default transcript platforms without a separate prompt-reconstruction source:

| Source | Why excluded |
|---|---|
| Copilot OTEL | Token/telemetry rows, not prompts |
| Mux | `session-usage.json` usage buckets only |
| Antigravity usage rows | tokscale cache/RPC data; agy's own conversation store is the `agy` source |
| Synthetic | Provider retagging over another platform, not an independent session store |
| Cursor IDE usage CSV | Usage accounting; use `cursor-cli` for local CLI chat stores |

## Workflow

1. Run `sessions.search` with the likely `source` values and two or more `query` lanes. Omit `source` only when the product is unknown: that scans every store. Add `includeSubagents: true` when the work may have run inside a delegated agent; child sessions are excluded from `sessions.list` and `sessions.search` by default.
2. If results are noisy, add `cwd`, `model`, `since` or `until`.
3. Read likely hits with `transcript.read` slices, or `sessions.get` for the `subagents` array: every child session (Claude Task/workflow agents, Codex thread spawns, OpenCode child sessions, agy and omo-harness children) with its own id, `agent` label and raw path.
4. Open raw `path` files for exact quotes, tool calls and evidence.

## Subagent linkage cheat sheet

| Platform | Child identity | Parent linkage | Agent label |
|---|---|---|---|
| Claude | `projects/<proj>/<sid>/subagents/**/agent-<agentId>.jsonl` | directory `<sid>` | `agent-*.meta.json` `agentType` |
| Codex | thread row + own rollout JSONL | `thread_spawn_edges` / `source.subagent.thread_spawn.parent_thread_id` | `agent_nickname (agent_role)` |
| OpenCode | `session` table row / `storage/session/**.json` | `parent_id` column / `parentID` field | `agent` column |
| Aside | own `sessions/<date>_<id>/messages.jsonl` transcript | `parent_id` column in `state.db` `sessions` | child session's `title` column (task description) |
| agy | own `brain/<id>/` transcript | `parent_conversation_id` / `conversation_parents` | `agent_name` |
| omo-harness | own `threads/<id>/` folder | `thread.json` `parent_thread` | `harness/surface` |

## Parallelism

Selected sources are scanned concurrently and their transcripts parsed concurrently, at most `workers` at a time (default 4 x cores, 8 to 64):

```js
await cas.sessions.search({ source: ["senpi", "opencode"], query: ["commit", "deploy"], since: "30d", workers: 32 })
```

Omitting `source` searches every store on the machine; pass the likely ones whenever the user names or implies a product. One source per value; a comma-joined value is refused.

The default scan is intentionally probe-first: optional platforms check for exact store roots before globbing or opening files. This avoids expensive home-wide searches while still making newly installed local agents visible without changing the command.

OpenCode is read differently from raw JSONL stores: `opencode db path` locates its SQLite database, which is read directly; `opencode session list --format json` is the fallback, and `messages/` / `parts/` are only joined when neither answers or explicit `root` values name a file store.

## Evidence rule

Never answer "what happened in a session" from the normalized preview alone. Use the preview to locate candidates, then inspect a `transcript.read` slice, the raw transcript, or `sessions.get` output.
