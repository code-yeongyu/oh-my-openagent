import { describe, expect, it } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { HostClient, ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext, StoragePort } from "../src/kernel/micro-feature.ts"
import { createTeamsFeature, HARD_REJECTED_AGENTS, validateMembers, type TeamsConfig } from "../src/features/teams.ts"

class MemStorage implements StoragePort {
  readonly map = new Map<string, unknown>()
  async get(key: string): Promise<unknown> { return this.map.get(key) }
  async set(key: string, value: unknown): Promise<void> { this.map.set(key, value) }
  async delete(key: string): Promise<void> { this.map.delete(key) }
}
const client: HostClient = {
  session: { prompt: async () => ({}), promptAsync: async () => ({}), messages: async () => ({}), abort: async () => ({}) },
}
const toolCtx: ToolContext = { sessionID: "ses-1", ask: async () => undefined, abort: () => {} }
function makeCtx(projectDir: string, config: TeamsConfig, options: Record<string, unknown> = {}): FeatureContext<TeamsConfig> {
  return {
    log: () => {}, location: { directory: projectDir, worktree: projectDir }, options, config, client,
    storage: new MemStorage(), paths: { agentDir: projectDir, dataDir: projectDir, projectDir },
    injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
    services: new Map(), deferStartupWork: () => {},
  }
}
async function call(tools: Record<string, V1ToolDefinition> | undefined, name: string, args: Record<string, unknown>): Promise<unknown> {
  const t = tools?.[name]
  if (!t) throw new Error(`missing tool ${name}`)
  return t.execute(args, toolCtx)
}
function rec(v: unknown): Record<string, unknown> {
  if (typeof v !== "object" || v === null) throw new Error(`expected object, got ${String(v)}`)
  return v as Record<string, unknown>
}
const members: Array<{ agent: string; kind: "subagent_type" | "category" }> = [
  { agent: "sisyphus", kind: "subagent_type" },
  { agent: "atlas", kind: "category" },
]

describe("teams validateMembers", () => {
  it("given eligible members, when validated, then normalized members are returned", () => {
    expect(validateMembers({ name: "alpha", members })).toEqual(members)
    expect(validateMembers(members)).toEqual(members)
    expect(validateMembers([{ agent: "sisyphus-junior" }])).toEqual([{ agent: "sisyphus-junior", kind: "subagent_type" }])
  })

  it("given each hard-rejected agent, when validated, then it throws naming the agent", () => {
    for (const agent of HARD_REJECTED_AGENTS) {
      expect(() => validateMembers({ members: [{ agent, kind: "subagent_type" }] })).toThrow(`"${agent}"`)
      expect(() => validateMembers({ members: [{ agent, kind: "subagent_type" }] })).toThrow("hard-rejected")
    }
    expect(HARD_REJECTED_AGENTS).toContain("oracle")
    expect(HARD_REJECTED_AGENTS).toContain("prometheus")
  })

  it("given an empty member list, when validated, then it throws", () => {
    expect(() => validateMembers({ name: "x", members: [] })).toThrow("non-empty members")
    expect(() => validateMembers({ name: "x" })).toThrow("non-empty members")
  })

  it("given case-variant hard-rejected agents, when validated, then it throws naming the normalized agent", () => {
    expect(() => validateMembers({ members: [{ agent: "Oracle", kind: "subagent_type" }] })).toThrow('"oracle"')
    expect(() => validateMembers({ members: [{ agent: " PROMETHEUS ", kind: "category" }] })).toThrow("hard-rejected")
  })

  it("given unknown agents and categories, when validated, then it throws", () => {
    expect(() => validateMembers({ members: [{ agent: "totally-fake", kind: "subagent_type" }] })).toThrow("not an eligible team member")
    expect(() => validateMembers({ members: [{ agent: "bogus", kind: "category" }] })).toThrow("not a known team member category")
    expect(() => validateMembers({ members: [{ agent: "sis yphus", kind: "subagent_type" }] })).toThrow("invalid team member agent name")
    expect(() => validateMembers({ members: [{ agent: "../oracle", kind: "subagent_type" }] })).toThrow("invalid team member agent name")
  })

  it("given the conditional agent hephaestus, when validated as subagent_type, then it throws as conditional", () => {
    expect(() => validateMembers({ members: [{ agent: "hephaestus", kind: "subagent_type" }] })).toThrow("conditionally eligible")
  })

  it("given duplicates, bad kinds, and oversize lists, when validated, then it throws", () => {
    expect(() => validateMembers({ members: [{ agent: "sisyphus" }, { agent: "SISYPHUS" }] })).toThrow("duplicate team member")
    expect(() => validateMembers({ members: [{ agent: "sisyphus", kind: "sidekick" }] })).toThrow("invalid kind")
    expect(() => validateMembers({ members: [{ agent: "sisyphus", kind: 7 }] })).toThrow("invalid kind")
    const many = Array.from({ length: 9 }, (_, i) => ({ agent: `deep-${i}`, kind: "category" as const }))
    expect(() => validateMembers({ members: many })).toThrow("at most 8 members")
  })

  it("given known categories, when validated, then they are accepted and normalized", () => {
    expect(validateMembers([{ agent: "Deep", kind: "Category" }])).toEqual([{ agent: "deep", kind: "category" }])
    expect(validateMembers([{ agent: "atlas", kind: "category" }])).toEqual([{ agent: "atlas", kind: "category" }])
  })
})

describe("teams feature disabled mode", () => {
  it("given team_mode disabled, when team_create runs, then it returns the disabled notice and writes nothing", async () => {
    // given
    const dir = mkdtempSync(join(tmpdir(), "omoport-teams-off-"))
    try {
      const reg = await createTeamsFeature().init(makeCtx(dir, { enabled: false }))
      const tools = reg.tools as Record<string, V1ToolDefinition> | undefined
      // when
      const out = rec(await call(tools, "team_create", { name: "alpha", members }))
      // then
      expect(out["error"]).toBe("team_mode disabled")
      expect(String(out["notice"])).toContain("team_mode.enabled")
      expect(existsSync(join(dir, ".omo", "teams", "alpha"))).toBe(false)
      expect(rec(await call(tools, "team_list", {}))["error"]).toBe("team_mode disabled")
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe("teams feature enabled", () => {
  it("given a tmp project dir, when team tools run, then config/state/mailbox round-trip on disk", async () => {
    // given
    const dir = mkdtempSync(join(tmpdir(), "omoport-teams-"))
    try {
      const reg = await createTeamsFeature().init(makeCtx(dir, { enabled: true }))
      const tools = reg.tools as Record<string, V1ToolDefinition> | undefined
      // when creating
      const created = rec(await call(tools, "team_create", { name: "alpha", members }))
      // then files exist with the spec round-tripped
      expect(created["name"]).toBe("alpha")
      const root = join(dir, ".omo", "teams", "alpha")
      const config = JSON.parse(readFileSync(join(root, "config.json"), "utf8")) as Record<string, unknown>
      expect(config["name"]).toBe("alpha")
      expect(config["members"]).toEqual(members)
      expect(existsSync(join(root, "state.json"))).toBe(true)
      expect(existsSync(join(root, "mailbox"))).toBe(true)
      // when listing and status
      const list = rec(await call(tools, "team_list", {}))
      const teams = list["teams"] as Array<Record<string, unknown>>
      expect(teams.map((t) => t["name"])).toEqual(["alpha"])
      const status = rec(await call(tools, "team_status", { name: "alpha" }))
      expect(status["status"]).toBe("active")
      expect(status["members"]).toEqual(members)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it("given an existing team, when a message and task are added, then both persist in state and mailbox", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omoport-teams-msg-"))
    try {
      const reg = await createTeamsFeature().init(makeCtx(dir, { enabled: true }))
      const tools = reg.tools as Record<string, V1ToolDefinition> | undefined
      await call(tools, "team_create", { name: "alpha", members })
      const msg = rec(await call(tools, "team_send_message", { name: "alpha", to: "sisyphus", body: "hello team" }))
      expect(msg["delivered"]).toBe(true)
      const task = rec(await call(tools, "team_task_create", { name: "alpha", title: "build it" }))
      expect(task["title"]).toBe("build it")
      const listed = rec(await call(tools, "team_task_list", { name: "alpha" }))
      expect((listed["tasks"] as Array<Record<string, unknown>>).map((t) => t["title"])).toEqual(["build it"])
      const onDisk = JSON.parse(readFileSync(join(dir, ".omo", "teams", "alpha", "state.json"), "utf8")) as Record<string, unknown>
      expect((onDisk["messages"] as Array<Record<string, unknown>>)[0]?.["body"]).toBe("hello team")
      // mailbox file really persists, with the message round-tripped from disk
      const mailboxDir = join(dir, ".omo", "teams", "alpha", "mailbox")
      const files = readdirSync(mailboxDir).sort()
      expect(files).toEqual(["000001-sisyphus.json"])
      expect(String(msg["mailboxFile"])).toBe(files[0])
      const stored = JSON.parse(readFileSync(join(mailboxDir, files[0] as string), "utf8")) as Record<string, unknown>
      expect(stored["to"]).toBe("sisyphus")
      expect(stored["body"]).toBe("hello team")
      expect(typeof stored["at"]).toBe("number")
      // a second message gets a distinct file and does not overwrite the first
      await call(tools, "team_send_message", { name: "alpha", to: "atlas", body: "second" })
      expect(readdirSync(mailboxDir).sort()).toEqual(["000001-sisyphus.json", "000002-atlas.json"])
      // tasklist.jsonl really persists the created task
      const lines = readFileSync(join(dir, ".omo", "teams", "alpha", "tasklist.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)
      expect(lines.map((l) => l["title"])).toEqual(["build it"])
      expect(lines[0]?.["status"]).toBe("queued")
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it("given a hard-rejected member via team_create, when executed, then an error names the agent and nothing is written", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omoport-teams-reject-"))
    try {
      const reg = await createTeamsFeature().init(makeCtx(dir, { enabled: true }))
      const tools = reg.tools as Record<string, V1ToolDefinition> | undefined
      const out = rec(await call(tools, "team_create", { name: "bad", members: [{ agent: "oracle", kind: "subagent_type" }] }))
      expect(String(out["error"])).toContain("oracle")
      expect(String(out["error"])).toContain("hard-rejected")
      expect(existsSync(join(dir, ".omo", "teams", "bad"))).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it("given an existing team, when deleted, then its directory is removed and status errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omoport-teams-del-"))
    try {
      const reg = await createTeamsFeature().init(makeCtx(dir, { enabled: true }, { team_mode: { enabled: true } }))
      const tools = reg.tools as Record<string, V1ToolDefinition> | undefined
      await call(tools, "team_create", { name: "alpha", members })
      const del = rec(await call(tools, "team_delete", { name: "alpha" }))
      expect(del["deleted"]).toBe(true)
      expect(existsSync(join(dir, ".omo", "teams", "alpha"))).toBe(false)
      expect(String(rec(await call(tools, "team_status", { name: "alpha" }))["error"])).toContain("not found")
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it("given a fresh feature instance over the same dir (restart), when tasks are got and updated, then updates persist to state and tasklist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omoport-teams-task-restart-"))
    try {
      const first = (await createTeamsFeature().init(makeCtx(dir, { enabled: true }))).tools as Record<string, V1ToolDefinition>
      await call(first, "team_create", { name: "alpha", members })
      const created = rec(await call(first, "team_task_create", { name: "alpha", title: "build it" }))
      const id = String(created["id"])
      const second = (await createTeamsFeature().init(makeCtx(dir, { enabled: true }))).tools as Record<string, V1ToolDefinition>
      const got = rec(await call(second, "team_task_get", { name: "alpha", taskId: id }))
      expect(got["title"]).toBe("build it")
      expect(got["status"]).toBe("queued")
      const updated = rec(await call(second, "team_task_update", { name: "alpha", id, status: "in-progress" }))
      expect(updated["status"]).toBe("in_progress")
      const third = (await createTeamsFeature().init(makeCtx(dir, { enabled: true }))).tools as Record<string, V1ToolDefinition>
      expect(rec(await call(third, "team_task_get", { name: "alpha", id }))["status"]).toBe("in_progress")
      const onDisk = JSON.parse(readFileSync(join(dir, ".omo", "teams", "alpha", "state.json"), "utf8")) as Record<string, unknown>
      expect((onDisk["tasks"] as Array<Record<string, unknown>>)[0]?.["status"]).toBe("in_progress")
      const lines = readFileSync(join(dir, ".omo", "teams", "alpha", "tasklist.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>)
      expect(lines.map((l) => l["status"])).toEqual(["queued", "in_progress"])
      expect(String(rec(await call(third, "team_task_get", { name: "alpha", id: "task-999" }))["error"])).toContain("not found")
      expect(String(rec(await call(third, "team_task_update", { name: "alpha", id, status: "bogus" }))["error"])).toContain("invalid task status")
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it("given state.json deleted after writes, when the feature restarts, then tasks and mailbox messages are rebuilt without overwriting mailbox files", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omoport-teams-rebuild-"))
    try {
      const first = (await createTeamsFeature().init(makeCtx(dir, { enabled: true }))).tools as Record<string, V1ToolDefinition>
      await call(first, "team_create", { name: "alpha", members })
      await call(first, "team_send_message", { name: "alpha", to: "sisyphus", body: "first" })
      await call(first, "team_task_create", { name: "alpha", title: "kept task" })
      rmSync(join(dir, ".omo", "teams", "alpha", "state.json"))
      const second = (await createTeamsFeature().init(makeCtx(dir, { enabled: true }))).tools as Record<string, V1ToolDefinition>
      const status = rec(await call(second, "team_status", { name: "alpha" }))
      expect((status["tasks"] as Array<Record<string, unknown>>).map((t) => t["title"])).toEqual(["kept task"])
      expect((status["messages"] as Array<Record<string, unknown>>).map((m) => m["body"])).toEqual(["first"])
      await call(second, "team_send_message", { name: "alpha", to: "sisyphus", body: "second" })
      const files = readdirSync(join(dir, ".omo", "teams", "alpha", "mailbox")).sort()
      expect(files).toEqual(["000001-sisyphus.json", "000002-sisyphus.json"])
      const firstStored = JSON.parse(readFileSync(join(dir, ".omo", "teams", "alpha", "mailbox", files[0] as string), "utf8")) as Record<string, unknown>
      expect(firstStored["body"]).toBe("first")
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it("given traversal team names and recipients, when tools run, then they are rejected and nothing outside the team dir is touched", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omoport-teams-traversal-"))
    try {
      const reg = await createTeamsFeature().init(makeCtx(dir, { enabled: true }))
      const tools = reg.tools as Record<string, V1ToolDefinition>
      await call(tools, "team_create", { name: "alpha", members })
      expect(String(rec(await call(tools, "team_delete", { name: "../alpha" }))["error"])).toContain("invalid team name")
      expect(String(rec(await call(tools, "team_status", { name: "../../etc" }))["error"])).toContain("invalid team name")
      expect(String(rec(await call(tools, "team_send_message", { name: "alpha", to: "../evil", body: "x" }))["error"])).toContain("invalid message recipient")
      expect(String(rec(await call(tools, "team_task_create", { name: "..", title: "x" }))["error"])).toContain("invalid team name")
      expect(existsSync(join(dir, ".omo", "teams", "alpha", "config.json"))).toBe(true)
      expect(existsSync(join(dir, ".omo", "evil.json"))).toBe(false)
      expect(readdirSync(join(dir, ".omo", "teams", "alpha", "mailbox"))).toEqual([])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})

describe("teams feature disabled mode (all tools)", () => {
  it("given team_mode disabled, when every tool runs, then each returns the disabled notice and nothing is written", async () => {
    // given
    const dir = mkdtempSync(join(tmpdir(), "omoport-teams-off-all-"))
    try {
      const reg = await createTeamsFeature().init(makeCtx(dir, { enabled: false }))
      const tools = reg.tools as Record<string, V1ToolDefinition>
      // when
      const calls: Array<[string, Record<string, unknown>]> = [
        ["team_create", { name: "alpha", members }],
        ["team_list", {}],
        ["team_status", { name: "alpha" }],
        ["team_delete", { name: "alpha" }],
        ["team_send_message", { name: "alpha", to: "sisyphus", body: "hi" }],
        ["team_task_create", { name: "alpha", title: "t" }],
        ["team_task_list", { name: "alpha" }],
        ["team_task_get", { name: "alpha", id: "task-1" }],
        ["team_task_update", { name: "alpha", id: "task-1", status: "completed" }],
      ]
      // then
      for (const [name, args] of calls) {
        const out = rec(await call(tools, name, args))
        expect(out["error"], name).toBe("team_mode disabled")
        expect(out["disabled"], name).toBe(true)
      }
      expect(existsSync(join(dir, ".omo"))).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it("given config explicitly disabled but options claiming enabled, when a tool runs, then explicit config wins and nothing is written", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omoport-teams-off-precedence-"))
    try {
      const reg = await createTeamsFeature().init(makeCtx(dir, { enabled: false }, { team_mode: { enabled: true } }))
      const tools = reg.tools as Record<string, V1ToolDefinition>
      const out = rec(await call(tools, "team_create", { name: "alpha", members }))
      expect(out["error"]).toBe("team_mode disabled")
      expect(existsSync(join(dir, ".omo"))).toBe(false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it("given a corrupt state.json, when status is requested on an enabled team, then mailbox/tasklist rebuild is used instead of failing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omoport-teams-corrupt-"))
    try {
      const reg = await createTeamsFeature().init(makeCtx(dir, { enabled: true }))
      const tools = reg.tools as Record<string, V1ToolDefinition>
      await call(tools, "team_create", { name: "alpha", members })
      await call(tools, "team_task_create", { name: "alpha", title: "survives" })
      writeFileSync(join(dir, ".omo", "teams", "alpha", "state.json"), "{not json", "utf8")
      const status = rec(await call(tools, "team_status", { name: "alpha" }))
      expect(status["error"]).toBeUndefined()
      expect((status["tasks"] as Array<Record<string, unknown>>).map((t) => t["title"])).toEqual(["survives"])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
