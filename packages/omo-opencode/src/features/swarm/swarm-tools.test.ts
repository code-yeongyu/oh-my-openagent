/// <reference path="../../../../bun-test.d.ts" />
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { OhMyOpenCodeConfig } from "../../config/schema"
import { createSwarmToolsRecord } from "../../plugin/tool-registry-swarm-tools"
import { SwarmStore } from "./store"

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "swarm-tools-"))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function fakeCtx(): never {
  return { directory: root } as never
}

function config(enabled: boolean): OhMyOpenCodeConfig {
  return { swarm: { enabled } } as OhMyOpenCodeConfig
}

async function runTool(
  record: Record<string, { execute: (args: never, ctx: never) => Promise<string> }>,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const toolDef = record[name]!
  const out = await toolDef.execute(args as never, { sessionID: "test-session" } as never)
  return JSON.parse(out) as Record<string, unknown>
}

describe("swarm tool registry gating", () => {
  test("#given swarm disabled /#when createSwarmToolsRecord /#then empty record (default-off parity)", () => {
    expect(Object.keys(createSwarmToolsRecord({ pluginConfig: config(false), ctx: fakeCtx() }))).toEqual([])
  })

  test("#given swarm enabled /#when createSwarmToolsRecord /#then the full Captain tool surface registers", () => {
    const names = Object.keys(createSwarmToolsRecord({ pluginConfig: config(true), ctx: fakeCtx() })).sort()
    expect(names).toContain("swarm_create")
    expect(names).toContain("swarm_launch_crew")
    expect(names).toContain("swarm_drive_write")
    expect(names).toContain("swarm_issue_claim")
    expect(names).toContain("swarm_execute")
    expect(names).toContain("swarm_verify_prepare")
    expect(names).toContain("swarm_cloud_status")
    expect(names).toContain("swarm_wake_enqueue")
    expect(names).toContain("swarm_wake_flush")
    expect(names).toContain("swarm_compact_read")
  })
})

describe("swarm end-to-end captain flow", () => {
  test("#given enabled swarm /#when create, launch before approval, approve, launch, spend-cap park /#then each gate fires in order", async () => {
    const record = createSwarmToolsRecord({ pluginConfig: config(true), ctx: fakeCtx() }) as never as Record<
      string,
      { execute: (args: never, ctx: never) => Promise<string> }
    >

    const created = await runTool(record, "swarm_create", {
      swarm_id: "flow1",
      goal: "audit auth boundaries",
      spend_cap_usd: 10,
      crew_memory_gb: 64,
      allowed_models: ["anthropic/claude-opus-4-5"],
      open_issue_count: 3,
    })
    expect(created["ok"]).toBe(true)
    const ask = created["ask"] as { id: string }

    const early = await runTool(record, "swarm_launch_crew", {
      swarm_id: "flow1",
      crew_id: "crew-1",
      title: "scan",
      model: "anthropic/claude-opus-4-5",
    })
    expect(early["ok"]).toBe(false)
    expect(String(early["error"])).toContain("awaiting approval")

    const approved = await runTool(record, "swarm_ask_answer", {
      swarm_id: "flow1",
      ask_id: ask.id,
      status: "approved",
      actor: "user",
    })
    expect(approved["ok"]).toBe(true)

    const launched = await runTool(record, "swarm_launch_crew", {
      swarm_id: "flow1",
      crew_id: "crew-1",
      title: "scan",
      model: "anthropic/claude-opus-4-5",
    })
    expect(launched["ok"]).toBe(true)

    const blockedModel = await runTool(record, "swarm_launch_crew", {
      swarm_id: "flow1",
      crew_id: "crew-2",
      title: "scan2",
      model: "openai/gpt-5",
    })
    expect(blockedModel["ok"]).toBe(false)

    const spent = await runTool(record, "swarm_record_spend", { swarm_id: "flow1", amount_usd: 10 })
    expect(spent["parked"]).toBe(true)

    const store = new SwarmStore({ projectRoot: root, id: "flow1" })
    expect(store.load()?.status).toBe("parked")
    const limitAsks = store.load()!.asks.filter((a) => a.kind === "limit-exhausted" && a.status === "open")
    expect(limitAsks).toHaveLength(1)
  })

  test("#given a drive write through the tool /#when CAS replay /#then idempotent version returned", async () => {
    const record = createSwarmToolsRecord({ pluginConfig: config(true), ctx: fakeCtx() }) as never as Record<
      string,
      { execute: (args: never, ctx: never) => Promise<string> }
    >
    await runTool(record, "swarm_create", { swarm_id: "flow2", goal: "g", spend_cap_usd: 100 })
    const w1 = await runTool(record, "swarm_drive_write", {
      swarm_id: "flow2",
      path: "briefs/a.md",
      content: "hello",
      author: "crew-1",
      write_id: "w-1",
    })
    const w2 = await runTool(record, "swarm_drive_write", {
      swarm_id: "flow2",
      path: "briefs/a.md",
      content: "hello",
      author: "crew-1",
      write_id: "w-1",
    })
    expect(w1["version"]).toBe(1)
    expect(w2["replayed"]).toBe(true)
  })

  test("#given non-urgent then urgent wake events /#when enqueued through the tools /#then non-urgent held, urgent immediate, compact read trims to newest 12", async () => {
    const record = createSwarmToolsRecord({ pluginConfig: config(true), ctx: fakeCtx() }) as never as Record<
      string,
      { execute: (args: never, ctx: never) => Promise<string> }
    >
    await runTool(record, "swarm_create", { swarm_id: "flow3", goal: "g", spend_cap_usd: 100 })
    const held = await runTool(record, "swarm_wake_enqueue", {
      swarm_id: "flow3",
      thread_id: "crew-1",
      kind: "complete",
      summary: "scan done",
    })
    expect(held["verdict"]).toBe("held")
    expect(held["pending"]).toBe(1)
    const urgent = await runTool(record, "swarm_wake_enqueue", {
      swarm_id: "flow3",
      thread_id: "crew-2",
      kind: "failure",
      summary: "build broke",
    })
    expect(urgent["verdict"]).toBe("immediate")

    const messages = Array.from({ length: 20 }, (_, i) => ({
      role: "worker",
      text: `m${i}`,
      drive_paths: i === 3 ? ["briefs/old.md"] : [],
    }))
    const read = await runTool(record, "swarm_compact_read", {
      swarm_id: "flow3",
      title: "crew-1 thread",
      messages,
    })
    expect(read["omittedCount"]).toBe(8)
    expect((read["messages"] as { text: string }[])[0]?.text).toBe("m8")
    expect(read["drivePaths"]).toEqual(["briefs/old.md"])
  })
})
