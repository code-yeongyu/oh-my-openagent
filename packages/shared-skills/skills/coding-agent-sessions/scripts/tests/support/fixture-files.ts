// Synthetic stores for the file-backed sources (JSONL, JSON and markdown transcripts).
import { join } from "node:path"
import { type JsonMap, userText, writeJson, writeJsonl, writeText } from "./fixture-core.ts"

const EDGE_PROMPTS = ["alpha-edge", "needle-middle-only", "omega-edge"] as const

export function buildOpenclaw(home: string): void {
  const root = join(home, ".openclaw")
  const session = (id: string, cwd: string, prompt: string): JsonMap[] => [
    { type: "session", id, timestamp: "2026-06-10T00:00:00Z", cwd },
    { type: "message", timestamp: "2026-06-10T00:00:01Z", message: { role: "user", content: userText(prompt) } },
  ]
  writeJsonl(
    join(root, "agents", "main", "sessions", "openclaw-1.jsonl"),
    session("openclaw-1", "/tmp/openclaw", "openclaw build alpha"),
  )
  writeJsonl(
    join(root, "sessions", "openclaw-2.jsonl"),
    session("openclaw-2", "/tmp/openclaw", "openclaw top-level prompt"),
  )
  writeJsonl(
    join(root, "session-backups", "b1", "openclaw-3.jsonl"),
    session("openclaw-3", "/tmp/openclaw", "openclaw backup prompt"),
  )
  writeJsonl(
    join(root, "session-backups", "b2", "sessions", "openclaw-4.jsonl"),
    session("openclaw-4", "/tmp/openclaw", "openclaw nested backup prompt"),
  )
}

export function buildDroid(home: string): void {
  const dir = join(home, ".factory", "sessions", "-tmp-droid")
  writeJsonl(join(dir, "droid-1.jsonl"), [
    { type: "session_start", id: "droid-1", timestamp: "2026-06-12T00:00:00Z", cwd: "/tmp/droid" },
    {
      type: "message",
      timestamp: "2026-06-12T00:00:01Z",
      message: {
        role: "user",
        content: [
          { type: "text", text: "<system-reminder>noise</system-reminder>" },
          { type: "text", text: "droid real prompt alpha-edge" },
        ],
      },
    },
    { type: "message", timestamp: "2026-06-12T00:00:02Z", message: { role: "user", content: "needle-middle-only" } },
    { type: "message", timestamp: "2026-06-12T00:00:03Z", message: { role: "user", content: "omega-edge" } },
  ])
  writeJson(join(dir, "droid-1.settings.json"), {
    model: "droid-synthetic",
    tokenUsage: { inputTokens: 11, outputTokens: 7, note: "skip" },
  })
}

export function buildAmp(home: string): void {
  writeJson(join(home, ".local", "share", "amp", "threads", "T-amp-1.json"), {
    id: "T-amp-1",
    created: 1771748797025,
    env: { initial: { trees: [{ uri: "file:///tmp/amp" }], tags: ["other", "model:claude-synthetic-amp"] } },
    messages: [
      { role: "user", content: userText("amp prompt alpha") },
      { role: "assistant", content: userText("amp answer") },
      { role: "user", content: userText("amp last prompt") },
    ],
  })
}

export function buildGemini(home: string): void {
  writeJson(join(home, ".gemini", "tmp", "hash1", "chats", "session-1.json"), {
    sessionId: "gemini-1",
    projectHash: "hash1",
    startTime: "2026-06-13T00:00:00Z",
    lastUpdated: "2026-06-13T00:10:00Z",
    messages: [
      { type: "user", content: "gemini prompt alpha" },
      { type: "gemini", content: "gemini answer" },
      { type: "user", content: "gemini last prompt" },
    ],
  })
}

export function buildKimi(home: string): void {
  writeJsonl(
    join(home, ".kimi", "sessions", "proj", "kimi-1", "wire.jsonl"),
    EDGE_PROMPTS.map((prompt, index) => ({
      type: "TurnBegin",
      timestamp: 1781300000 + index,
      payload: { user_input: prompt },
    })),
  )
}

export function buildQwen(home: string): void {
  writeJsonl(join(home, ".qwen", "projects", "proj", "chats", "qwen-1.jsonl"), [
    {
      sessionId: "qwen-1",
      type: "user",
      timestamp: "2026-06-14T00:00:00Z",
      cwd: "/tmp/qwen",
      message: { role: "user", content: userText("qwen prompt alpha") },
    },
    {
      sessionId: "qwen-1",
      type: "assistant",
      timestamp: "2026-06-14T00:00:01Z",
      model: "qwen-synthetic",
      message: { role: "assistant", content: userText("qwen answer") },
    },
  ])
}

export function buildCodebuff(home: string): void {
  writeJson(join(home, ".config", "manicode", "projects", "proj", "chats", "chat-1", "chat-messages.json"), [
    { role: "human", content: "codebuff prompt alpha" },
    { role: "assistant", content: "codebuff answer" },
    { type: "user", content: "codebuff last prompt" },
  ])
}

export function buildVscodeTasks(home: string): void {
  const storage = join(home, ".config", "Code", "User", "globalStorage")
  const task = (extension: string, id: string, prompt: string): void =>
    writeJson(join(storage, extension, "tasks", id, "api_conversation_history.json"), [
      { role: "user", content: userText(prompt) },
      { role: "assistant", content: userText("task answer") },
    ])
  task("rooveterinaryinc.roo-cline", "roo-task", "roo prompt alpha")
  task("kilocode.kilo-code", "kilo-task", "kilo code prompt")
  task("saoudrizwan.claude-dev", "cline-task", "cline prompt")
}

export function buildAider(home: string): void {
  writeText(
    join(home, "local-workspaces", "repo", ".aider.chat.history.md"),
    "# aider chat started at 2026-06-10 00:00:00\n\n#### aider prompt alpha\n\nassistant reply\n\n" +
      "# aider chat started at 2026-06-11 09:30:00\n\n#### aider second prompt\n\nassistant reply\n",
  )
}

export function buildKiro(home: string): void {
  const dir = join(home, ".kiro", "sessions", "cli")
  const state = (id: string): JsonMap => ({
    session_id: id,
    cwd: "/tmp/kiro",
    session_state: {
      rts_model_state: { model_info: { model_id: "kiro-synthetic" } },
      conversation_metadata: { user_turn_metadatas: [{ message_ids: ["prompt-1", "assistant-1"] }] },
    },
  })
  writeJson(join(dir, "kiro-session.json"), state("kiro-session"))
  writeJsonl(join(dir, "kiro-session.jsonl"), [
    {
      version: "v1",
      kind: "Prompt",
      data: {
        message_id: "prompt-1",
        content: [
          { kind: "text", data: "kiro prompt alpha" },
          { kind: "image", data: "skip" },
        ],
        meta: { timestamp: 1770983426.42 },
      },
    },
    {
      version: "v1",
      kind: "AssistantMessage",
      data: { message_id: "assistant-1", content: [{ kind: "text", data: "kiro answer" }] },
    },
  ])
  writeJson(join(dir, "metadata-only.json"), state("metadata-only"))
}
