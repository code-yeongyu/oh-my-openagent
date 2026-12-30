// Boots the built extension bundles in a FRESH bun process for bundled-config-loader.test.ts, because the config schemas
// are built once per process and `bun test` shares one. Prints one JSON line.
//
// Every zod copy in the process reads `jitless` from one global config object each time it builds an object schema, so a
// getter there sees which bundle built it. Neither bundle has built its config schemas when registration starts.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FakeExtensionAPI } from "../../../test-support/fake-extension-api"
import { MODEL_ROUTING_RESOLVE_RPC_METHOD } from "../../components/task/model-routing-rpc"

const bundle = (name: string): string => new URL(`../../../plugin/extensions/${name}`, import.meta.url).href

async function main() {
  const home = mkdtempSync(join(tmpdir(), "omo-bundled-config-"))
  const cwd = process.cwd()
  try {
    process.env.HOME = home
    // The startup config migration walks up from process.cwd(): from the checkout it reaches the real home's omo.jsonc.
    process.chdir(home)
    delete process.env.OMO_HOME
    const built: Record<string, number> = { "omo.js": 0, "omo-task.js": 0 }
    Reflect.set(globalThis, "__zod_globalConfig", {
      get jitless(): undefined {
        const builder = new Error().stack?.match(/[\\/]extensions[\\/]([\w-]+\.js)/)?.[1]
        if (builder !== undefined) built[builder] = (built[builder] ?? 0) + 1
        return undefined
      },
    })
    await import(bundle("omo-task.js"))
    const loaded: unknown = await import(bundle("omo.js"))
    const register: unknown = Reflect.get(Object(loaded), "default")
    if (typeof register !== "function") throw new Error("omo.js exports no extension factory")
    for (const name of Object.keys(built)) built[name] = 0

    const pi = new FakeExtensionAPI()
    pi.cwd = home
    const rpc = new Map<string, (data: unknown) => unknown>()
    Reflect.set(pi, "rpc", {
      emit() {},
      handle: (name: string, handler: (data: unknown) => unknown) => void rpc.set(name, handler),
    })
    await register(pi)
    const schemasBuilt = { omo: built["omo.js"], task: built["omo-task.js"] }

    const routing = async (): Promise<unknown> =>
      Reflect.get(Object(await rpc.get(MODEL_ROUTING_RESOLVE_RPC_METHOD)?.({})), "code")
    const beforeEdit = await routing()
    mkdirSync(join(home, ".omo"), { recursive: true })
    writeFileSync(join(home, ".omo", "omo.json"), "{ not json")
    return { schemasBuilt, beforeEdit, afterEdit: await routing() }
  } finally {
    process.chdir(cwd)
    rmSync(home, { recursive: true, force: true })
  }
}

console.log(JSON.stringify(await main()))
process.exit(0)
