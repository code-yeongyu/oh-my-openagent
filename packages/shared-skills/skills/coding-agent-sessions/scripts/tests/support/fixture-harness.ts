// Synthetic stores for the two sources with no Python ancestor: omo-harness threads and Antigravity (agy).
import { join } from "node:path"
import { type JsonMap, writeDb, writeJson, writeJsonl } from "./fixture-core.ts"

type Turn = { readonly message: string; readonly usage?: JsonMap; readonly cost?: number }

export type ThreadFixture = {
  readonly thread: string
  readonly harness: string
  readonly surface?: string
  readonly parent?: string
  readonly turns: readonly Turn[]
  readonly native?: { readonly id: string; readonly file: string }
}

export function writeThread(stateDir: string, fixture: ThreadFixture): string {
  const dir = join(stateDir, "threads", fixture.thread)
  writeJson(join(dir, "thread.json"), {
    thread: fixture.thread,
    name: `${fixture.thread}-name`,
    harness: fixture.harness,
    ...(fixture.surface === undefined ? {} : { surface: fixture.surface }),
    cwd: "/tmp/harness-work",
    model: "synthetic-model",
    created_at: "2026-11-01T00:00:00.000Z",
    updated_at: "2026-11-01T00:05:00.000Z",
    ...(fixture.parent === undefined ? {} : { parent_thread: fixture.parent }),
  })
  if (fixture.native !== undefined)
    writeJson(join(dir, "session.json"), { id: fixture.native.id, file: fixture.native.file })
  writeJsonl(join(dir, "events.ndjson"), [{ seq: 1, turn_id: "t0001", kind: "turn_started" }])
  fixture.turns.forEach((turn, index) => {
    const turnDir = join(dir, "turns", `t${String(index + 1).padStart(4, "0")}`)
    writeJson(join(turnDir, "request.json"), { turn_id: `t${index + 1}`, message: turn.message })
    writeJson(join(turnDir, "result.json"), {
      turn_id: `t${index + 1}`,
      status: "success",
      ...(turn.usage === undefined ? {} : { usage: turn.usage }),
      ...(turn.cost === undefined ? {} : { cost_usd: turn.cost }),
    })
  })
  return join(dir, "thread.json")
}

export type AgyConversation = {
  readonly id: string
  readonly prompts: readonly string[]
  readonly parent?: string
  readonly agent?: string
  readonly workspace?: string
}

export function writeAgyStore(
  root: string,
  conversations: readonly AgyConversation[],
  parentsTable: readonly (readonly [string, string])[] = [],
): void {
  writeDb(join(root, "conversation_summaries.db"), [
    "CREATE TABLE conversation_summaries (conversation_id text, title text NOT NULL DEFAULT '', step_count integer NOT NULL DEFAULT 0, last_modified_time datetime NOT NULL, workspace_uris text NOT NULL, agent_name text NOT NULL DEFAULT '', parent_conversation_id text NOT NULL DEFAULT '')",
    "CREATE TABLE conversation_parents (conversation_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL) WITHOUT ROWID",
    ...conversations.map((conversation) => ({
      sql: "INSERT INTO conversation_summaries VALUES (?, 'title', ?, '2026-11-02 10:00:00.000000000+00:00', ?, ?, ?)",
      params: [
        conversation.id,
        conversation.prompts.length * 2,
        JSON.stringify(conversation.workspace === undefined ? [] : [conversation.workspace]),
        conversation.agent ?? "",
        conversation.parent ?? "",
      ],
    })),
    ...parentsTable.map(([child, parent]) => ({
      sql: "INSERT INTO conversation_parents VALUES (?, ?)",
      params: [child, parent],
    })),
  ])
  for (const conversation of conversations) writeAgyTranscript(root, conversation.id, conversation.prompts)
}

export function writeAgyTranscript(root: string, id: string, prompts: readonly string[]): void {
  const rows: JsonMap[] = []
  prompts.forEach((prompt, index) => {
    rows.push({
      step_index: index * 2,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: `2026-11-02T09:0${index}:00Z`,
      content: prompt,
    })
    rows.push({
      step_index: index * 2 + 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: `2026-11-02T09:0${index}:30Z`,
      content: "synthetic answer",
    })
  })
  writeJsonl(join(root, "brain", id, ".system_generated", "logs", "transcript_full.jsonl"), rows)
}
