// given / when / then
// WHATS-NOT-DONE gap 6: the generic dori prompt loader covers duty and
// nudge assets, the lanes feature exposes them on the "dori-prompts"
// service, and the duty tick renders nudge inbox text from nudge.md.

import { afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ToolContext } from "../src/kernel/host-types.ts"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import { loadDoriPrompts } from "../src/prompts/ultrawork-prompts.ts"
import { createDoriLanesFeature, DORI_PROMPTS_SERVICE_KEY } from "../src/features/dori-lanes.ts"
import { createDoriWatchersFeature, dutyTick } from "../src/features/dori-watchers.ts"
import { createLane, listInbox, updateLane } from "../src/features/dori-lane-store.ts"

const T0 = Date.UTC(2026, 11, 20, 0, 0, 0)
const MIN = 60_000

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeCtx(dataDir: string): { ctx: FeatureContext; services: Map<string, unknown> } {
  const services = new Map<string, unknown>()
  return {
    services,
    ctx: {
      log: () => {},
      location: { directory: dataDir, worktree: dataDir },
      options: {},
      config: {},
      client: {
        session: { prompt: async () => null, promptAsync: async () => null, messages: async () => [], abort: async () => null },
      },
      storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
      paths: { agentDir: dataDir, dataDir, projectDir: dataDir },
      injector: { inject: async () => ({ status: "dispatched" as const }), isActive: async () => false },
      services,
      deferStartupWork: () => {},
    },
  }
}

type ToolDef = { execute(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown> }
const toolCtx: ToolContext = { sessionID: "ses-prompt", ask: async () => undefined, abort: () => {} }

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

describe("loadDoriPrompts", () => {
  test("#given the staged assets #when loaded #then all five dori prompts are present", () => {
    // given / when
    const prompts = loadDoriPrompts()

    // then
    for (const name of ["lead", "review", "lane-footer", "duty", "nudge"] as const) {
      expect(typeof prompts[name]).toBe("string")
      expect((prompts[name] ?? "").length).toBeGreaterThan(0)
    }
    expect(prompts["nudge"] ?? "").toContain("<key>")
    expect(prompts["nudge"] ?? "").toContain("<duration>")
    expect(prompts["duty"] ?? "").toContain("duty")
  })
})

describe("dori-lanes prompt service", () => {
  test("#given the lanes feature #when initialized #then the dori-prompts service exposes duty and nudge", async () => {
    // given
    const dataDir = makeTempDir("dori-prompts-data-")
    const { ctx, services } = makeCtx(dataDir)
    const feature = createDoriLanesFeature({ cwd: dataDir })

    // when
    await feature.init(ctx)
    const service = asRecord(services.get(DORI_PROMPTS_SERVICE_KEY))
    const prompts = asRecord(service["prompts"])
    const getPrompt = service["getPrompt"] as (name: string) => string | undefined

    // then
    expect(typeof prompts["duty"]).toBe("string")
    expect(typeof prompts["nudge"]).toBe("string")
    expect(getPrompt("duty")).toBe(prompts["duty"] as string)
    expect(getPrompt("nudge")).toBe(prompts["nudge"] as string)
  })
})

describe("duty tick nudge template", () => {
  test("#given a waiting lane and a custom nudge template #when the tick nudges #then the inbox text is rendered from the template", async () => {
    // given
    const dataDir = makeTempDir("nudge-template-data-")
    const doriDir = join(dataDir, "dori")
    createLane(
      doriDir,
      { key: "wait-lane", placement: "web", status: "waiting" },
      { now: T0 },
    )
    updateLane(doriDir, "wait-lane", { lastActivityAt: T0, lastReportAt: T0 }, { now: T0 })

    // when
    const result = await dutyTick({
      dataDir,
      now: T0 + 10 * MIN,
      nudgeTemplate: "CUSTOM <key> WAIT <duration> END",
    })

    // then
    expect(result.nudged).toEqual(["wait-lane"])
    const queued = listInbox(doriDir, "wait-lane", { state: "queued" })
    const nudge = queued.find((entry) => entry.text.includes("CUSTOM"))
    expect(nudge?.text).toBe("CUSTOM wait-lane WAIT 10min END")
  })

  test("#given the watchers feature with staged assets #when duty_status runs #then prompt presence is reported loaded", async () => {
    // given
    const dataDir = makeTempDir("duty-status-data-")
    const { ctx } = makeCtx(dataDir)
    const feature = createDoriWatchersFeature({ now: () => T0 })
    const registration = await feature.init(ctx)
    const tools = registration.tools as Record<string, ToolDef>

    // when
    const status = asRecord(await tools["duty_status"]?.execute({}, toolCtx))

    // then
    expect(status["prompts"]).toMatchObject({ dutyLoaded: true, nudgeLoaded: true })
  })
})
