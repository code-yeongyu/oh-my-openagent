// Synthetic stores for the SQLite-backed sources, plus Aside (a state.db index beside JSONL transcripts).
import { join } from "node:path"
import { userText, utf8, writeDb, writeJson, writeJsonl } from "./fixture-core.ts"

export function buildKodu(home: string): void {
  writeDb(join(home, ".config", "Code", "User", "globalStorage", "kodu-ai.claude-dev-experimental", "db", "Azad.db"), [
    "CREATE TABLE tasks (id TEXT PRIMARY KEY, created_at INTEGER, updated_at INTEGER, name TEXT, dir_absolute_path TEXT, tokens_in INTEGER, tokens_out INTEGER, cache_writes INTEGER, cache_reads INTEGER, cost INTEGER)",
    "CREATE TABLE messages (id TEXT PRIMARY KEY, task_id TEXT, role TEXT, content TEXT, model_id TEXT, started_at INTEGER, finished_at INTEGER, tokens_in INTEGER, tokens_out INTEGER, cache_writes INTEGER, cache_reads INTEGER, cost INTEGER)",
    "INSERT INTO tasks VALUES ('kodu-task', 1781400000000, 1781400300000, 'kodu title', '/tmp/kodu', 1, 2, 3, 4, 5)",
    {
      sql: "INSERT INTO messages VALUES ('m1', 'kodu-task', 'user', ?, 'kodu-synthetic', 1781400100000, 1781400120000, 1, 0, 0, 0, 0)",
      params: [JSON.stringify(userText("kodu prompt alpha"))],
    },
    "INSERT INTO messages VALUES ('m2', 'kodu-task', 'assistant', 'answer', 'kodu-synthetic', 1781400130000, 1781400140000, 0, 2, 0, 0, 5)",
    "INSERT INTO messages VALUES ('m3', 'kodu-task', 'user', 'kodu last prompt', 'kodu-synthetic', 1781400150000, 1781400160000, 0, 0, 0, 0, 0)",
  ])
}

export function buildCursorCli(home: string): void {
  const root = join(home, ".cursor")
  writeDb(join(root, "chats", "hash", "cursor-session", "store.db"), [
    "CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB)",
    "CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)",
    {
      sql: "INSERT INTO blobs VALUES ('b1', ?)",
      params: [utf8({ role: "user", content: "<user_info>metadata</user_info>" })],
    },
    {
      sql: "INSERT INTO blobs VALUES ('b2', ?)",
      params: [utf8({ role: "user", content: userText("<user_query>\ncursor prompt alpha\n</user_query>") })],
    },
    { sql: "INSERT INTO blobs VALUES ('b3', ?)", params: [utf8({ role: "assistant", content: "cursor answer" })] },
    { sql: "INSERT INTO blobs VALUES ('b4', ?)", params: [new Uint8Array([0xff, 0xfe, 0x00])] },
  ])
  writeJson(join(root, "prompt_history.json"), ["cursor prompt alpha"])
}

function messageDb(path: string, table: string, prompt: string): void {
  writeDb(path, [
    `CREATE TABLE ${table} (session_id TEXT, role TEXT, data TEXT, created_at INTEGER)`,
    {
      sql: `INSERT INTO ${table} VALUES ('s1', 'user', ?, 1770983426420)`,
      params: [JSON.stringify({ role: "user", content: userText(prompt) })],
    },
    {
      sql: `INSERT INTO ${table} VALUES ('s1', 'assistant', ?, 1770983427420)`,
      params: [
        JSON.stringify({ role: "assistant", modelID: "claude-synthetic", providerID: "anthropic", content: "answer" }),
      ],
    },
    { sql: `INSERT INTO ${table} VALUES ('s1', 'user', ?, 1770983428420)`, params: ["plain last prompt"] },
    {
      sql: `INSERT INTO ${table} VALUES ('s2', 'assistant', ?, 1770983429420)`,
      params: [JSON.stringify({ role: "assistant", content: "no user turn" })],
    },
  ])
}

export function buildMessageTableStores(home: string): void {
  messageDb(join(home, ".local", "share", "kilo", "kilo.db"), "message", "kilo cli prompt alpha")
  messageDb(join(home, ".hermes", "state.db"), "messages", "hermes prompt alpha")
  messageDb(join(home, ".local", "share", "goose", "sessions", "sessions.db"), "messages", "goose prompt alpha")
}

export function buildCrush(home: string): void {
  writeDb(join(home, ".local", "share", "crush", "crush.db"), [
    "CREATE TABLE messages (session_id TEXT, role TEXT, parts TEXT, created_at INTEGER)",
    {
      sql: "INSERT INTO messages VALUES ('s1', 'user', ?, 1770983426420)",
      params: [JSON.stringify(userText("crush prompt alpha"))],
    },
    {
      sql: "INSERT INTO messages VALUES ('s1', 'assistant', ?, 1770983427420)",
      params: [JSON.stringify(userText("crush answer"))],
    },
  ])
}

export function buildZed(home: string): void {
  writeDb(join(home, "Library", "Application Support", "Zed", "threads", "threads.db"), [
    "CREATE TABLE threads (id TEXT, data_type TEXT, data BLOB, updated_at TEXT)",
    {
      sql: "INSERT INTO threads VALUES ('t1', 'json', ?, '2026-06-15T00:00:00Z')",
      params: [
        utf8({
          model: { provider: "zed.dev", model: "zed-synthetic" },
          messages: [{ role: "user", content: "zed prompt alpha" }],
        }),
      ],
    },
    {
      sql: "INSERT INTO threads VALUES ('t2', 'zstd', ?, '2026-06-15T00:00:00Z')",
      params: [new Uint8Array([1, 2, 3])],
    },
  ])
}

export function buildAside(home: string): void {
  const user = join(home, ".aside", "u", "0")
  const model = JSON.stringify({ provider: "synthetic-provider", modelId: "aside-synthetic", thinkingLevel: "medium" })
  writeDb(join(user, "state.db"), [
    "CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT NOT NULL, cwd TEXT NOT NULL, model TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)",
    {
      sql: "INSERT INTO sessions VALUES ('main1', NULL, 'Benefit research', '/tmp/aside-main', ?, 1785295598, 1785377046)",
      params: [model],
    },
    {
      sql: "INSERT INTO sessions VALUES ('child1', 'main1', 'Check settings context', '/tmp/aside-main', ?, 1785295600, 1785295700)",
      params: [model],
    },
  ])
  writeJsonl(join(user, "sessions", "2026-07-29_main1", "messages.jsonl"), [
    { role: "system-message", content: "skill docs", timestamp: 1785295598327 },
    { role: "user", content: "find the benefits alpha-edge", timestamp: 1785295598204 },
    {
      role: "assistant",
      content: userText("on it"),
      provider: "other-provider",
      model: "other-model",
      usage: { input: 28019, output: 406, totalTokens: 28425, cost: { total: 0.090147 } },
      timestamp: 1785295598449,
    },
    { role: "user", content: userText("needle-middle-only"), timestamp: 1785295598900 },
    { role: "user", content: "now summarize it omega-edge", timestamp: 1785295599000 },
  ])
  writeJsonl(join(user, "sessions", "2026-07-29_child1", "messages.jsonl"), [
    { role: "user", content: "verify the settings page", timestamp: 1785295600000 },
  ])
  writeJsonl(join(user, "agents", "main", "sessions", "2026-07-29_main1", "messages.jsonl"), [
    { role: "user", content: "mirror copy that must not be scanned", timestamp: 1785295601000 },
  ])
  writeJsonl(join(home, ".aside", "u", "1", "sessions", "2026-07-30_solo1", "messages.jsonl"), [
    { role: "user", content: "bare prompt", timestamp: 1785295598204 },
    {
      role: "assistant",
      content: userText("ok"),
      provider: "other-provider",
      model: "other-model",
      timestamp: 1785295598449,
    },
  ])
}
