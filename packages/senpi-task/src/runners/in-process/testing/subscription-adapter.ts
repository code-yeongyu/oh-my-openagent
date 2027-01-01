import { readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

// #18356. On a Claude subscription model the pinned engine decides by tool NAME which tools Claude
// Code serves as its own built-ins, under the built-in's schema. The engine exports none of that
// mapping, so it is taken from the one bundle chunk that defines it: the code a session really runs.

type OfferedTool = { readonly name: string; readonly parameters: unknown }

export type SubscriptionAdapter = {
  resolveSdkTools(context: { readonly tools: readonly OfferedTool[] }): {
    readonly sdkTools: readonly string[]
    readonly customTools: readonly OfferedTool[]
    readonly customToolNameToSdk: ReadonlyMap<string, string>
    readonly customToolNameToPi: ReadonlyMap<string, string>
  }
  mapPiToolNameToSdk(name: string, customToolNameToSdk: ReadonlyMap<string, string>): string
  mapSdkToolNameToPi(name: string, customToolNameToPi: ReadonlyMap<string, string>): string
  mapToolArgs(toolName: string, args: Readonly<Record<string, unknown>>): Record<string, unknown>
}

const ADAPTER_FUNCTIONS = ["resolveSdkTools", "mapPiToolNameToSdk", "mapSdkToolNameToPi", "mapToolArgs"] as const

function isSubscriptionAdapter(module: unknown): module is SubscriptionAdapter {
  return (
    typeof module === "object" &&
    module !== null &&
    ADAPTER_FUNCTIONS.every((name) => typeof Reflect.get(module, name) === "function")
  )
}

export async function loadSubscriptionAdapter(): Promise<SubscriptionAdapter> {
  const engineRoot = dirname(createRequire(import.meta.url).resolve("@code-yeongyu/senpi/package.json"))
  const chunkDir = join(engineRoot, "dist", "bundle", "chunks")
  const defining = readdirSync(chunkDir).filter((file) => {
    if (!file.endsWith(".js")) return false
    const source = readFileSync(join(chunkDir, file), "utf8")
    return source.includes("function resolveSdkTools(") && /export\s*\{[^}]*\bresolveSdkTools\b/.test(source)
  })
  const [chunk] = defining
  if (defining.length !== 1 || chunk === undefined) {
    throw new Error(
      `expected one engine chunk exporting the subscription adapter's resolveSdkTools, found ${defining.length}`,
    )
  }
  const module: unknown = await import(pathToFileURL(join(chunkDir, chunk)).href)
  if (!isSubscriptionAdapter(module)) throw new Error(`engine chunk ${chunk} no longer exports the tool mapping`)
  return module
}
