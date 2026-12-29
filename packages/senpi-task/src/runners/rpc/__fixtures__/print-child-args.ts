// Prints the start lines this process would give its RPC child and its model listing.
import { buildRpcModelCatalogSpawn, buildRpcSpawn } from "../spawn"

const spec = {
  task_id: "st_00000001",
  cwd: process.cwd(),
  state_dir: process.cwd(),
  model: "omo-mock/mock-1",
  prompt: "hello",
} as const
const shared = { isBunBinary: false, parentEnv: { PATH: "" }, resolveRpcEntry: () => "/engine/rpc-entry.js" }
// No engine on PATH: this runtime starts the engine's entry itself.
const fallback = { ...shared, platform: "linux" as const, resolveSenpiExecutable: () => null }
const lines: Record<string, readonly string[]> = {
  child: buildRpcSpawn(spec, fallback).args,
  models: buildRpcModelCatalogSpawn(spec, fallback).args,
}
const shim = process.argv[2]
if (shim !== undefined) {
  // A Windows npm shim: this runtime starts the CLI the shim's package declares.
  const npmShim = { ...shared, platform: "win32" as const, resolveSenpiExecutable: () => shim }
  lines["shim"] = buildRpcSpawn(spec, npmShim).args
}
console.log(JSON.stringify(lines))
