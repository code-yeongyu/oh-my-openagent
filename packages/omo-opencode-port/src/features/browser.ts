import { existsSync as fsExistsSync } from "node:fs"
import { join } from "node:path"
import type { ToolContext } from "../kernel/host-types.ts"
import type { MicroFeature } from "../kernel/micro-feature.ts"

export interface BrowserEngineStatus {
  name: string
  staged: boolean
}

export const BROWSER_ENGINE_NAMES: readonly string[] = ["omowright", "ultimate-browsing", "playwright"]

export interface BrowserFeatureDeps {
  enginesDir?: string
  stagedEngines?: readonly string[]
  engines?: readonly BrowserEngineStatus[]
  isStaged?: (name: string) => boolean
  exists?: (path: string) => boolean
  existsSync?: (path: string) => boolean
}

export interface BrowserToolDefinition {
  description: string
  args: Record<string, unknown>
  execute(args: Record<string, unknown>, ctx?: ToolContext): Promise<{ engines: BrowserEngineStatus[] }>
}

export function createBrowserFeature(deps: BrowserFeatureDeps = {}): MicroFeature {
  const defaultEnginesDir = join(import.meta.dir, "..", "..", "assets", "engines")

  const listEngines = (): BrowserEngineStatus[] => {
    if (deps.engines) {
      const stagedByName = new Map<string, boolean>()
      for (const engine of deps.engines) stagedByName.set(engine.name, engine.staged)
      return BROWSER_ENGINE_NAMES.map((name) => ({ name, staged: stagedByName.get(name) ?? false }))
    }
    return BROWSER_ENGINE_NAMES.map((name) => {
      let staged: boolean
      if (deps.stagedEngines) {
        staged = deps.stagedEngines.includes(name)
      } else if (deps.isStaged) {
        staged = deps.isStaged(name)
      } else {
        const dir = deps.enginesDir ?? defaultEnginesDir
        const exists = deps.exists ?? deps.existsSync ?? fsExistsSync
        staged = exists(join(dir, name))
      }
      return { name, staged }
    })
  }

  const browserStatus: BrowserToolDefinition = {
    description: "Report which browser engines are staged on disk.",
    args: {},
    async execute() {
      return { engines: listEngines() }
    },
  }

  return {
    name: "browser",
    apiVersion: 1,
    provides: ["browser"],
    claims: {
      tools: ["browser_status"],
      skills: ["browser", "ultimate-browsing"],
    },
    init(ctx) {
      void ctx
      return {
        tools: {
          browser_status: browserStatus,
        },
      }
    },
  }
}
