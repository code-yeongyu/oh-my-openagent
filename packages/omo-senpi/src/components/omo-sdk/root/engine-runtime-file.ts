import type { OmoFailure } from "../contract"
import type { EnginePort } from "../engine/port"
import type { UnexpectedPort } from "../unexpected-port"
import { type RuntimeFileExports, type RuntimeFileLoaders, runtimeFileAccess } from "./runtime-file"

// The engine port (slice E1c, models.list only) is its own lazily loaded runtime file, the one SDK file that leaves the
// installed engine's exports external and resolves them at run time; the root keeps only this loader.

type EngineRuntime = Pick<RuntimeFileExports["engine"], "defaultEnginePort">

const checkEngine = (file: Readonly<Record<string, unknown>>): EngineRuntime | string =>
  typeof file.defaultEnginePort === "function"
    ? (file as unknown as EngineRuntime)
    : "it has no defaultEnginePort function"

export function engineRuntimePort(
  load: RuntimeFileLoaders["loadEngineRuntime"],
  onUnexpected: UnexpectedPort | undefined,
): () => Promise<EnginePort | OmoFailure> {
  const [loadFile] = runtimeFileAccess(
    "engine",
    "engine",
    load ?? (() => import("#omo-sdk-engine-runtime")),
    checkEngine,
    onUnexpected,
  )
  let port: EnginePort | undefined
  return async () => {
    if (port !== undefined) return port
    const file = await loadFile()
    if ("kind" in file) return file
    const built = file.defaultEnginePort()
    port = built
    return built
  }
}
