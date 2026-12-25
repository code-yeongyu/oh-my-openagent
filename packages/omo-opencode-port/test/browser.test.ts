import { afterEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { FeatureContext } from "../src/kernel/micro-feature.ts"
import {
  BROWSER_ENGINE_NAMES,
  createBrowserFeature,
  type BrowserToolDefinition,
} from "../src/features/browser.ts"

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeFeatureContext(): FeatureContext {
  return {
    log: () => {},
    location: { directory: "/tmp", worktree: "/tmp" },
    options: {},
    config: {},
    client: {
      session: {
        prompt: async () => null,
        promptAsync: async () => null,
        messages: async () => null,
        abort: async () => null,
      },
    },
    storage: {
      get: async () => undefined,
      set: async () => {},
      delete: async () => {},
    },
    paths: { agentDir: "/tmp/agent", dataDir: "/tmp/data", projectDir: "/tmp" },
    injector: {
      inject: async () => ({ status: "dispatched" }),
      isActive: async () => false,
    },
    services: new Map<string, unknown>(),
    deferStartupWork: () => {},
  }
}

async function statusTool(deps?: Parameters<typeof createBrowserFeature>[0]) {
  const feature = createBrowserFeature(deps)
  const registration = await feature.init(makeFeatureContext())
  const tools = registration.tools as Record<string, BrowserToolDefinition>
  return { feature, tools }
}

describe("browser claims", () => {
  test("#given the factory #when inspected #then it claims only browser_status and the browser skills", async () => {
    const { feature, tools } = await statusTool()
    expect(feature.name).toBe("browser")
    expect(feature.claims?.tools).toEqual(["browser_status"])
    expect(feature.claims?.skills).toEqual(["browser", "ultimate-browsing"])
    expect(Object.keys(tools)).toEqual(["browser_status"])
  })
})

describe("browser_status tool", () => {
  test("#given staged engines are injected #when browser_status runs #then it returns the staged list shape", async () => {
    const { tools } = await statusTool({ stagedEngines: ["omowright", "ultimate-browsing"] })
    const result = await tools["browser_status"]!.execute({}, undefined)
    expect(result).toEqual({
      engines: [
        { name: "omowright", staged: true },
        { name: "ultimate-browsing", staged: true },
        { name: "playwright", staged: false },
      ],
    })
  })

  test("#given injected engines with unknown and duplicate entries #when browser_status runs #then it reports exactly the known engines", async () => {
    const { tools } = await statusTool({
      engines: [
        { name: "playwright", staged: true },
        { name: "not-an-engine", staged: true },
        { name: "omowright", staged: true },
        { name: "omowright", staged: false },
      ],
      stagedEngines: ["ultimate-browsing"],
    })
    const result = await tools["browser_status"]!.execute({})
    expect(result.engines).toEqual([
      { name: "omowright", staged: false },
      { name: "ultimate-browsing", staged: false },
      { name: "playwright", staged: true },
    ])
  })

  test("#given an engines directory on disk #when browser_status runs #then staged follows directory existence", async () => {
    const enginesDir = makeTempDir("omo-browser-engines-")
    mkdirSync(join(enginesDir, "omowright"), { recursive: true })
    mkdirSync(join(enginesDir, "playwright"), { recursive: true })
    const { tools } = await statusTool({ enginesDir })
    const result = await tools["browser_status"]!.execute({})
    expect(result.engines).toEqual([
      { name: "omowright", staged: true },
      { name: "ultimate-browsing", staged: false },
      { name: "playwright", staged: true },
    ])
  })

  test("#given no injected staging state #when browser_status runs #then every known engine is reported with a staged flag", async () => {
    const { tools } = await statusTool()
    const result = await tools["browser_status"]!.execute({})
    expect(result.engines.map((engine) => engine.name)).toEqual([...BROWSER_ENGINE_NAMES])
    for (const engine of result.engines) expect(typeof engine.staged).toBe("boolean")
  })
})
