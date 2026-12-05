// Synthetic stores for the sources with parent/child linkage: Claude, Codex, the pi family and OpenCode.
import { join } from "node:path"
import { type JsonMap, userText, writeDb, writeJson, writeJsonl } from "./fixture-core.ts"

const claudeUser = (sessionId: string, second: number, content: string, extra: JsonMap = {}): JsonMap => ({
  sessionId,
  type: "user",
  timestamp: `2026-06-10T06:56:${String(second).padStart(2, "0")}.048Z`,
  cwd: "/tmp/work",
  message: { role: "user", content },
  ...extra,
})

export function buildClaude(home: string): void {
  const root = join(home, ".claude")
  const project = join(root, "projects", "-tmp-work")
  const sub = join(project, "main-sid", "subagents")
  const workflow = join(sub, "workflows", "wf_1")
  writeJsonl(join(project, "main-sid.jsonl"), [
    claudeUser("main-sid", 20, "build the feature alpha-edge"),
    {
      sessionId: "main-sid",
      type: "assistant",
      timestamp: "2026-06-10T06:56:21.000Z",
      message: {
        role: "assistant",
        model: "claude-synthetic-1",
        content: [{ type: "text", text: "assistant-only-token reply" }],
        usage: { input: 10, output: 5, cacheRead: 3 },
      },
    },
    claudeUser("main-sid", 22, "needle-middle-only"),
    claudeUser("main-sid", 23, "ship it omega-edge"),
  ])
  writeJsonl(join(sub, "agent-abc.jsonl"), [
    claudeUser("main-sid", 30, "audit repos", { agentId: "abc", isSidechain: true }),
  ])
  writeJson(join(sub, "agent-abc.meta.json"), {
    agentType: "general-purpose",
    description: "Security sweep",
    toolUseId: "toolu_1",
  })
  writeJsonl(join(workflow, "agent-def.jsonl"), [
    claudeUser("main-sid", 40, "verify finding", { agentId: "def", isSidechain: true }),
  ])
  writeJson(join(workflow, "agent-def.meta.json"), { agentType: "Explore", description: "Verify finding" })
  writeJsonl(join(workflow, "journal.jsonl"), [{ type: "journal", sessionId: "main-sid" }])
  writeJsonl(join(root, "transcripts", "claude-beta.jsonl"), [
    {
      sessionId: "claude-beta",
      type: "user",
      timestamp: "2026-06-11T00:00:00Z",
      cwd: "/tmp/beta",
      content: "unrelated",
    },
    {
      sessionId: "claude-beta",
      type: "user",
      timestamp: "2026-06-11T00:00:03Z",
      cwd: "/tmp/beta",
      content: "alpha review notes",
    },
  ])
  writeJsonl(join(root, "pre-compact-session-histories", "claude-pc.jsonl"), [
    {
      sessionId: "claude-pc",
      type: "user",
      timestamp: "2026-05-02T00:00:00Z",
      cwd: "/tmp/pc",
      content: "pre compact prompt",
    },
  ])
}

const CODEX_NEW_SCHEMA =
  "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER NOT NULL, " +
  "updated_at INTEGER NOT NULL, source TEXT NOT NULL, model_provider TEXT NOT NULL, cwd TEXT NOT NULL, " +
  "model TEXT, first_user_message TEXT NOT NULL DEFAULT '', tokens_used INTEGER NOT NULL DEFAULT 0, " +
  "agent_nickname TEXT, agent_role TEXT)"
const CODEX_OLD_SCHEMA =
  "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER NOT NULL, " +
  "updated_at INTEGER NOT NULL, model_provider TEXT NOT NULL, cwd TEXT NOT NULL, " +
  "model TEXT, first_user_message TEXT NOT NULL DEFAULT '', tokens_used INTEGER NOT NULL DEFAULT 0)"

const codexUser = (text: string): JsonMap => ({
  type: "response_item",
  payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
})

export function buildCodex(home: string): void {
  const root = join(home, ".codex")
  const threadSeven = join(root, "sessions", "2026", "06", "02", "rollout-2026-06-02T00-00-00-thread-7.jsonl")
  const spawn = {
    subagent: {
      thread_spawn: { parent_thread_id: "parent-1", depth: 1, agent_nickname: "Mencius", agent_role: "worker" },
    },
  }
  writeDb(join(root, "state_9.sqlite"), [
    CODEX_NEW_SCHEMA,
    "CREATE TABLE thread_spawn_edges (parent_thread_id TEXT NOT NULL, child_thread_id TEXT NOT NULL PRIMARY KEY, status TEXT NOT NULL)",
    "INSERT INTO threads VALUES ('parent-1', '/tmp/p.jsonl', 1780300000, 1780300200, 'cli', 'openai', '/tmp/codex', 'gpt-synthetic', 'do it alpha', 9, NULL, NULL)",
    {
      sql: "INSERT INTO threads VALUES ('child-1', '/tmp/c.jsonl', 1780300050, 1780300210, ?, 'openai', '/tmp/codex', 'gpt-synthetic', 'sub task', 3, 'Mencius', 'worker')",
      params: [JSON.stringify(spawn)],
    },
    {
      sql: "INSERT INTO threads VALUES ('thread-7', ?, 1780400000, 1780400200, 'cli', 'openai', '/tmp/codex', 'gpt-synthetic', 'alpha-edge', 9, NULL, NULL)",
      params: [threadSeven],
    },
    "INSERT INTO thread_spawn_edges VALUES ('parent-1', 'child-1', 'closed')",
  ])
  writeDb(join(root, "state_5.sqlite"), [
    CODEX_OLD_SCHEMA,
    "INSERT INTO threads VALUES ('old-1', '/tmp/o.jsonl', 1770000000, 1770000200, 'openai', '/tmp/codex-old', 'gpt-legacy', 'legacy prompt', 1)",
  ])
  writeJsonl(threadSeven, [
    { type: "session_meta", payload: { id: "thread-7", cwd: "/tmp/codex", model_provider: "openai", source: "cli" } },
    codexUser("alpha-edge"),
    codexUser("needle-middle-only"),
    codexUser("omega-edge"),
  ])
  writeJsonl(join(root, "sessions", "2026", "06", "01", "rollout-2026-06-01T00-00-00-child-9.jsonl"), [
    {
      timestamp: "2026-06-01T00:00:00.000Z",
      type: "session_meta",
      payload: {
        id: "child-9",
        timestamp: "2026-06-01T00:00:00.000Z",
        cwd: "/tmp/codex",
        model_provider: "openai",
        source: {
          subagent: {
            thread_spawn: { parent_thread_id: "parent-9", depth: 1, agent_nickname: "Tesla", agent_role: "explorer" },
          },
        },
      },
    },
    { timestamp: "2026-06-01T00:00:01.000Z", ...codexUser("spawned task prompt") },
  ])
  writeJsonl(join(root, "archived_sessions", "rollout-2026-05-01T00-00-00-arch-1.jsonl"), [
    { timestamp: "2026-05-01T00:00:01.000Z", ...codexUser("archived rollout prompt") },
  ])
}

function piSession(path: string, id: string, cwd: string, prompt: string, agent?: string): void {
  const rows: JsonMap[] = [
    { type: "session", version: 3, id, timestamp: "2026-07-20T00:00:00.000Z", cwd },
    { type: "model_change", id: "m1", timestamp: "2026-07-20T00:00:00.100Z", model: "provider/synthetic-model" },
    {
      type: "message",
      id: "e1",
      timestamp: "2026-07-20T00:00:01.000Z",
      message: { role: "user", content: userText(prompt) },
    },
  ]
  if (agent !== undefined) {
    rows.splice(1, 0, {
      type: "session_meta",
      timestamp: "2026-07-20T00:00:00.050Z",
      payload: { id, source: { subagent: agent } },
    })
  }
  writeJsonl(path, rows)
}

export function buildPiFamily(home: string, xdgData: string): void {
  const stamp = "2026-07-20T00-00-00-000Z"
  const at = (base: string, project: string, id: string): string =>
    join(base, "sessions", project, `${stamp}_${id}.jsonl`)
  piSession(at(join(home, ".omo", "agent"), "-tmp-omo", "omo-current"), "omo-current", "/tmp/omo", "omo current prompt")
  piSession(
    at(join(home, ".senpi", "agent"), "-tmp-senpi", "senpi-legacy"),
    "senpi-legacy",
    "/tmp/senpi",
    "senpi legacy prompt",
  )
  piSession(
    at(join(home, ".omo", "agent"), "-tmp-overlap", "shared"),
    "shared",
    "/tmp/omo",
    "omo linked prompt",
    "sisyphus",
  )
  piSession(at(join(home, ".senpi", "agent"), "-tmp-overlap", "shared"), "shared", "/tmp/senpi", "legacy prompt")
  piSession(
    at(join(home, ".omo", "profiles", "work", "agent"), "-repo", "omo-profile"),
    "omo-profile",
    "/repo",
    "omo profile prompt",
  )
  piSession(at(join(xdgData, "senpi"), "-repo", "senpi-xdg"), "senpi-xdg", "/repo", "senpi xdg prompt")
  piSession(at(join(home, ".omp", "agent"), "-tmp-omp", "omp-1"), "omp-1", "/tmp/omp", "oh-my-pi prompt alpha")
  piSession(
    at(join(home, ".omp", "profiles", "work", "agent"), "-repo", "omp-work"),
    "omp-work",
    "/repo",
    "omp profile prompt",
  )
  piSession(
    at(join(xdgData, "omp", "profiles", "work"), "-repo", "omp-xdg"),
    "omp-xdg",
    "/repo",
    "omp xdg profile prompt",
  )
  piSession(at(join(home, ".gjc", "agent"), "-tmp-gjc", "gjc-1"), "gjc-1", "/tmp/gjc", "gajae-code prompt")
  piSession(at(join(xdgData, "gjc"), "-repo", "gjc-xdg"), "gjc-xdg", "/repo", "gjc xdg prompt")
}

const OPENCODE_SCHEMA =
  "CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL, title TEXT NOT NULL, " +
  "agent TEXT, model TEXT, cost REAL DEFAULT 0, tokens_input INTEGER DEFAULT 0, tokens_output INTEGER DEFAULT 0, " +
  "tokens_reasoning INTEGER DEFAULT 0, tokens_cache_read INTEGER DEFAULT 0, tokens_cache_write INTEGER DEFAULT 0, " +
  "time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, time_archived INTEGER)"

export function buildOpencodeDb(home: string): void {
  const insert =
    "INSERT INTO session (id, parent_id, directory, title, agent, model, cost, tokens_input, tokens_output, time_created, time_updated, time_archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  const model = JSON.stringify({ providerID: "anthropic", id: "claude-synthetic" })
  writeDb(join(home, ".local", "share", "opencode", "opencode.db"), [
    OPENCODE_SCHEMA,
    {
      sql: insert,
      params: [
        "ses_main",
        null,
        "/tmp/oc",
        "main work alpha",
        null,
        model,
        0.5,
        100,
        20,
        1781000000000,
        1781000200000,
        null,
      ],
    },
    {
      sql: insert,
      params: [
        "ses_child",
        "ses_main",
        "/tmp/oc",
        "explore docs (@explore subagent)",
        "explore",
        null,
        0,
        0,
        0,
        1781000100000,
        1781000190000,
        null,
      ],
    },
    {
      sql: insert,
      params: [
        "ses_archived",
        null,
        "/tmp/oc",
        "archived work",
        null,
        null,
        0,
        0,
        0,
        1780000000000,
        1780000100000,
        1780000200000,
      ],
    },
  ])
}

/** A store with no database: messages/ + parts/ joins and storage/session/ records, reached through an extra root. */
export function buildOpencodeFiles(root: string): void {
  const message = (id: string, role: string, created: number): JsonMap => ({
    id,
    sessionID: "ses_file1",
    role,
    time: { created },
    model: { providerID: "anthropic", modelID: "claude-file" },
    path: { cwd: "/tmp/oc-files" },
  })
  writeJson(join(root, "messages", "ses_file1", "msg_1.json"), message("msg_1", "user", 1781100000000))
  writeJson(join(root, "messages", "ses_file1", "msg_2.json"), message("msg_2", "assistant", 1781100001000))
  writeJson(join(root, "messages", "ses_file1", "msg_3.json"), message("msg_3", "user", 1781100002000))
  writeJson(join(root, "parts", "msg_1", "prt_1.json"), { sessionID: "ses_file1", text: "opencode file prompt alpha" })
  writeJson(join(root, "parts", "msg_3", "prt_1.json"), { sessionID: "ses_file1", text: "opencode file last prompt" })
  const store = join(root, "storage", "session", "hash1")
  writeJson(join(store, "ses_store_main.json"), {
    id: "ses_store_main",
    title: "storage main",
    directory: "/tmp/oc-store",
    time: { created: 1781200000000, updated: 1781200100000 },
  })
  writeJson(join(store, "ses_store_child.json"), {
    id: "ses_store_child",
    parentID: "ses_store_main",
    agent: "plan",
    title: "storage child task",
    directory: "/tmp/oc-store",
    time: { created: 1781200010000, updated: 1781200090000 },
  })
}
