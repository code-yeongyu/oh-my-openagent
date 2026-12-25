// given / when / then
// Loader mechanics only: loadPromptDir listing/reading/tolerance,
// resolveAssetsRoot layout mapping, dori-lanes prompt sourcing precedence
// (injected > assets > inline fallback), and the messenger status route
// handler core. Fixture strings are written by these tests and read back
// through the loader, so no staged prompt prose is pinned.

import { afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { ToolContext, V1ToolDefinition } from "../src/kernel/host-types.ts"
import type { FeatureContext, PromptGatePort } from "../src/kernel/micro-feature.ts"
import { loadPromptDir, resolveAssetsRoot } from "../src/prompts/ultrawork-prompts.ts"
import {
  createDoriLanesFeature,
  DORI_LEAD_PROMPT_FALLBACK,
  type DoriLanesDeps,
} from "../src/features/dori-lanes.ts"
import { readBrief } from "../src/features/dori-lane-store.ts"
import {
  handleMessengerDaemonRoute,
  type MessengerLoopsHandle,
  type MessengerLoopsStatus,
} from "../src/daemon/messenger-loops.ts"

const HERE = dirname(fileURLToPath(import.meta.url))
const DORI_ASSETS_DIR = join(HERE, "../assets/prompts/dori")

const tempRoots: string[] = []
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "prompts-loader-"))
  tempRoots.push(root)
  return root
}

function writePromptFile(assetsRoot: string, dirName: string, fileName: string, content: string): void {
  const dir = join(assetsRoot, "prompts", dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, fileName), content)
}

describe("loadPromptDir", () => {
  test("#given a tmp assets root with md files, a non-md file, and a *.md directory #when loadPromptDir runs #then it returns sorted md contents and skips the rest", () => {
    // given
    const assetsRoot = join(makeTempRoot(), "assets")
    writePromptFile(assetsRoot, "dori", "lead.md", "LEAD-FIXTURE\n")
    writePromptFile(assetsRoot, "dori", "duty.md", "DUTY-FIXTURE\n")
    writePromptFile(assetsRoot, "dori", "notes.txt", "NOT-MARKDOWN")
    mkdirSync(join(assetsRoot, "prompts", "dori", "odd.md"), { recursive: true })

    // when
    const loaded = loadPromptDir("dori", { assetsRoot })

    // then
    expect(Object.keys(loaded)).toEqual(["duty", "lead"])
    expect(loaded["duty"]).toBe("DUTY-FIXTURE\n")
    expect(loaded["lead"]).toBe("LEAD-FIXTURE\n")
  })

  test("#given a tmp package root (assets/prompts layout) #when loadPromptDir runs with that root #then the nested assets dir is found", () => {
    // given
    const packageRoot = makeTempRoot()
    writePromptFile(join(packageRoot, "assets"), "dori", "review.md", "REVIEW-FIXTURE")

    // when
    const loaded = loadPromptDir("dori", { assetsRoot: packageRoot })

    // then
    expect(loaded).toEqual({ review: "REVIEW-FIXTURE" })
  })

  test("#given a missing assets root or missing prompt dir #when loadPromptDir runs #then it returns an empty record instead of throwing", () => {
    // given
    const emptyRoot = join(makeTempRoot(), "assets")
    mkdirSync(emptyRoot, { recursive: true })

    // when
    const fromEmpty = loadPromptDir("dori", { assetsRoot: emptyRoot })
    const fromMissing = loadPromptDir("dori", { assetsRoot: join(emptyRoot, "no-such-root") })

    // then
    expect(fromEmpty).toEqual({})
    expect(fromMissing).toEqual({})
  })

  test("#given a traversal dirName #when loadPromptDir runs #then it returns an empty record", () => {
    // given
    const assetsRoot = join(makeTempRoot(), "assets")
    writePromptFile(assetsRoot, "dori", "lead.md", "LEAD-FIXTURE")

    // when
    const loaded = loadPromptDir("../dori", { assetsRoot })

    // then
    expect(loaded).toEqual({})
  })

  test("#given the staged dori assets #when loadPromptDir('dori') runs with no opts #then all five prompt names are exposed and contents match the staged files byte for byte", () => {
    // given
    const expectedFooter = readFileSync(join(DORI_ASSETS_DIR, "lane-footer.md"), "utf8")

    // when
    const loaded = loadPromptDir("dori")

    // then
    expect(Object.keys(loaded).sort()).toEqual(["duty", "lane-footer", "lead", "nudge", "review"])
    expect(loaded["lane-footer"]).toBe(expectedFooter)
  })
})

describe("resolveAssetsRoot", () => {
  test("#given a src-layout module url #when resolveAssetsRoot runs #then it maps to the package assets dir", () => {
    // given
    const url = "file:///pkg/src/prompts/ultrawork-prompts.ts"

    // when
    const resolved = resolveAssetsRoot(url)

    // then
    expect(resolved).toBe("/pkg/assets")
  })

  test("#given a dist-bundle module url #when resolveAssetsRoot runs #then it maps to the package assets dir", () => {
    // given
    const url = "file:///pkg/dist/index.js"

    // when
    const resolved = resolveAssetsRoot(url)

    // then
    expect(resolved).toBe("/pkg/assets")
  })

  test("#given a plain path in the src layout #when resolveAssetsRoot runs #then it maps to the package assets dir", () => {
    // given
    const path = "/pkg/src/prompts/some-loader.ts"

    // when
    const resolved = resolveAssetsRoot(path)

    // then
    expect(resolved).toBe("/pkg/assets")
  })

  test("#given an unrelated module url #when resolveAssetsRoot runs #then it resolves to undefined", () => {
    // given
    const url = "file:///opt/other/tool.ts"

    // when
    const resolved = resolveAssetsRoot(url)

    // then
    expect(resolved).toBeUndefined()
  })

  test("#given no url (this module) #when resolveAssetsRoot runs #then it resolves to the real assets dir holding prompts/dori", () => {
    // given
    const expectedLead = join(HERE, "../assets", "prompts", "dori", "lead.md")

    // when
    const resolved = resolveAssetsRoot()

    // then
    expect(resolved).toBeDefined()
    expect(existsSync(join(resolved ?? "", "prompts", "dori", "lead.md"))).toBe(true)
    expect(existsSync(expectedLead)).toBe(true)
  })
})

const toolCtx: ToolContext = { sessionID: "ses-lead", ask: async () => undefined, abort: () => {} }

async function makeDoriHarness(deps: DoriLanesDeps): Promise<{
  tools: Record<string, V1ToolDefinition>
  agents: Record<string, Record<string, unknown>>
  storeDir: string
  dataDir: string
}> {
  const dataDir = makeTempRoot()
  const injector: PromptGatePort = {
    inject: async () => ({ status: "dispatched" }),
    isActive: async () => false,
  }
  const feature = createDoriLanesFeature({ cwd: dataDir, now: () => 1_700_000_000_000, ...deps })
  const ctx: FeatureContext = {
    log: () => {},
    location: { directory: dataDir, worktree: dataDir },
    options: {},
    config: {},
    client: { session: { prompt: async () => null, promptAsync: async () => null, messages: async () => [], abort: async () => null } },
    storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
    paths: { agentDir: dataDir, dataDir, projectDir: dataDir },
    injector,
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  }
  const registration = await feature.init(ctx)
  return {
    tools: (registration.tools ?? {}) as Record<string, V1ToolDefinition>,
    agents: (registration.agents ?? {}) as Record<string, Record<string, unknown>>,
    storeDir: join(dataDir, "dori"),
    dataDir,
  }
}

async function startLane(tools: Record<string, V1ToolDefinition>, key: string): Promise<Record<string, unknown>> {
  const tool = tools["lane_start"]
  if (tool === undefined) throw new Error("lane_start not registered")
  const raw: unknown = await tool.execute(
    { key, placement: "web", brief: "# Lane brief\nPlacement: web\n\nFix the fixture." },
    toolCtx,
  )
  if (raw === null || typeof raw !== "object") throw new Error("lane_start returned a non-object")
  return raw as Record<string, unknown>
}

describe("dori-lanes prompt sourcing", () => {
  test("#given injected laneFooter and lead prompts #when init registers agents and lane_start writes the brief #then the footer <key> template is fully substituted and the lead prompt is the injected text", async () => {
    // given
    const harness = await makeDoriHarness({
      prompts: { laneFooter: "FOOTER <key> END <key>", lead: "LEAD-INJECTED" },
    })

    // when
    const result = await startLane(harness.tools, "demo-lane")

    // then
    expect(result["ok"]).toBe(true)
    const brief = readBrief(harness.storeDir, "demo-lane") ?? ""
    expect(brief).toContain("FOOTER demo-lane END")
    expect(brief).not.toContain("<key>")
    expect(harness.agents["dori-lead"]?.["prompt"]).toBe("LEAD-INJECTED")
    const expectedReview = readFileSync(join(DORI_ASSETS_DIR, "review.md"), "utf8")
    expect(harness.agents["dori-reviewer"]?.["prompt"]).toBe(expectedReview)
  })

  test("#given a promptsRoot tmp assets dir #when init runs #then agent prompts and the lane footer come from those files", async () => {
    // given
    const assetsRoot = join(makeTempRoot(), "assets")
    writePromptFile(assetsRoot, "dori", "lane-footer.md", "ROOTFOOTER <key>")
    writePromptFile(assetsRoot, "dori", "lead.md", "ROOTLEAD")
    const harness = await makeDoriHarness({ promptsRoot: assetsRoot })

    // when
    const result = await startLane(harness.tools, "demo-lane")

    // then
    expect(result["ok"]).toBe(true)
    const brief = readBrief(harness.storeDir, "demo-lane") ?? ""
    expect(brief).toContain("ROOTFOOTER demo-lane")
    expect(harness.agents["dori-lead"]?.["prompt"]).toBe("ROOTLEAD")
  })

  test("#given a promptsRoot with no assets #when lane_start runs #then the inline footer and fallback agent prompts are used unchanged", async () => {
    // given
    const missingRoot = join(makeTempRoot(), "no-assets")
    const harness = await makeDoriHarness({ promptsRoot: missingRoot })

    // when
    const result = await startLane(harness.tools, "demo-lane")

    // then
    expect(result["ok"]).toBe(true)
    const brief = readBrief(harness.storeDir, "demo-lane") ?? ""
    expect(brief).toContain("Lane operating notes (added by dori-lanes):")
    expect(brief).toContain('lane_report { key: "demo-lane"')
    expect(harness.agents["dori-lead"]?.["prompt"]).toBe(DORI_LEAD_PROMPT_FALLBACK)
    expect(typeof harness.agents["dori-reviewer"]?.["prompt"]).toBe("string")
  })
})

function fakeLoopsStatus(): MessengerLoopsStatus {
  return {
    running: true,
    doriRoot: "/tmp/dori-fixture",
    dataDir: "/tmp",
    inboundPath: "/tmp/dori-fixture/messenger/inbound.jsonl",
    inboundCount: 3,
    platforms: {
      telegram: { enabled: true, mode: "poll", configured: true, presence: "unsupported", lastOffset: 9 },
      slack: { enabled: false, mode: "external_watch", configured: true, presence: "not_configured" },
      discord: { enabled: false, mode: "not_configured", configured: false, presence: "not_configured" },
    },
  }
}

function fakeHandle(status: () => MessengerLoopsStatus): MessengerLoopsHandle {
  return {
    stop: () => {},
    tickNow: async () => ({ platforms: {}, presence: {} }),
    status,
    doriRoot: "/tmp/dori-fixture",
    dataDir: "/tmp",
    inboundPath: "/tmp/dori-fixture/messenger/inbound.jsonl",
    telegramOffsetPath: "/tmp/dori-fixture/messenger/telegram-offset.json",
  }
}

describe("handleMessengerDaemonRoute", () => {
  test("#given a live loops handle #when GET /messenger/status runs #then it returns 200 with the handle status body including paths", () => {
    // given
    const status = fakeLoopsStatus()
    const handle = fakeHandle(() => status)

    // when
    const routed = handleMessengerDaemonRoute("/messenger/status", "GET", { handle })

    // then
    expect(routed).toEqual({ status: 200, body: status })
  })

  test("#given a loopsStatus function source #when GET /messenger/status runs #then it returns 200 with that status body", () => {
    // given
    const status = fakeLoopsStatus()

    // when
    const routed = handleMessengerDaemonRoute("/messenger/status", "GET", { loopsStatus: () => status })

    // then
    expect(routed).toEqual({ status: 200, body: status })
  })

  test("#given no handle and no loopsStatus #when GET /messenger/status runs #then it returns the honest not-running 200 shape without path keys", () => {
    // given
    const ctxOptions = [{}, { handle: null }] as const

    // when
    const results = ctxOptions.map((ctx) => handleMessengerDaemonRoute("/messenger/status", "GET", ctx))

    // then
    for (const routed of results) {
      expect(routed?.status).toBe(200)
      const body = routed?.body as Record<string, unknown>
      expect(body["running"]).toBe(false)
      expect(body["inboundCount"]).toBe(0)
      const platforms = body["platforms"] as Record<string, Record<string, unknown>>
      expect(platforms["telegram"]).toMatchObject({ enabled: false, mode: "not_configured" })
      expect(platforms["slack"]).toMatchObject({ enabled: false, mode: "not_configured" })
      expect(platforms["discord"]).toMatchObject({ enabled: false, mode: "not_configured" })
      expect(Object.keys(body)).not.toContain("doriRoot")
      expect(Object.keys(body)).not.toContain("inboundPath")
      expect(Object.keys(body)).not.toContain("dataDir")
    }
  })

  test("#given the status path with a query and trailing slash #when GET runs #then the normalized path still routes to 200", () => {
    // given
    const handle = fakeHandle(fakeLoopsStatus)

    // when
    const routed = handleMessengerDaemonRoute("/messenger/status/?verbose=1", "get", { handle })

    // then
    expect(routed?.status).toBe(200)
  })

  test("#given the status path with a non-GET method #when the route runs #then it returns the 405 shape", () => {
    // given
    const handle = fakeHandle(fakeLoopsStatus)

    // when
    const routed = handleMessengerDaemonRoute("/messenger/status", "POST", { handle })

    // then
    expect(routed).toEqual({ status: 405, body: { error: "method not allowed" } })
  })

  test("#given an unknown path #when GET runs #then the route returns undefined so the caller falls through", () => {
    // given
    const handle = fakeHandle(fakeLoopsStatus)

    // when
    const otherPlatform = handleMessengerDaemonRoute("/messenger/other", "GET", { handle })
    const doriPath = handleMessengerDaemonRoute("/dori/status", "GET", { handle })

    // then
    expect(otherPlatform).toBeUndefined()
    expect(doriPath).toBeUndefined()
  })

  test("#given a handle whose status() throws #when GET runs #then the route returns a 500 error body", () => {
    // given
    const handle = fakeHandle(() => {
      throw new Error("status exploded")
    })

    // when
    const routed = handleMessengerDaemonRoute("/messenger/status", "GET", { handle })

    // then
    expect(routed).toEqual({ status: 500, body: { error: "status exploded" } })
  })
})
