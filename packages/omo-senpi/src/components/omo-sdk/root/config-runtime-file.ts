import type { OmoFailure } from "../contract"
import type { UnexpectedPort } from "../unexpected-port"
import { type RuntimeFileExports, type RuntimeFileLoaders, runtimeFileAccess } from "./runtime-file"

// The SDK root's config runtime file at its boundary (its lazily loaded row "config", next to threads): what the root
// takes from the file, the check a loaded file passes before any config call uses it, and the one path that loads it.

/** What the root takes from its config runtime file: functions only. */
export type ConfigRuntime = RuntimeFileExports["config"]

export type CheckedConfigRuntime = Omit<ConfigRuntime, "RUNTIME_STAMP">

// Every function the root takes from the file: the one table a loaded file is checked against.
const CONFIG_RUNTIME_CALLS = [
  "configStatus",
  "explainConfig",
  "checkPolicy",
  "readModelSwaps",
  "sessionFileFor",
  "installedEngineVersion",
  "editConfig",
  "revertConfig",
  "nodeConfigFiles",
] as const satisfies readonly (keyof CheckedConfigRuntime)[]

// After the loader's stamp check; the answer names the check that failed, never a value read from the file.
function checkRuntime(file: Readonly<Record<string, unknown>>): CheckedConfigRuntime | string {
  const missing = CONFIG_RUNTIME_CALLS.find((name) => typeof file[name] !== "function")
  if (missing !== undefined) return `it has no ${missing} function`
  return Object.fromEntries(CONFIG_RUNTIME_CALLS.map((name) => [name, file[name]])) as CheckedConfigRuntime
}

/**
 * The config runtime file of one config namespace, loaded on the first config call through the runtime-file loader:
 * kept while it holds, loaded again on the next call after a refusal, which answers internal_error with fixed text and
 * its exception at the logger port alone.
 */
export function configRuntimeAccess(
  options: Pick<RuntimeFileLoaders, "loadConfigRuntime"> & { readonly onUnexpected?: UnexpectedPort },
): () => Promise<CheckedConfigRuntime | OmoFailure> {
  const [load] = runtimeFileAccess(
    "config",
    "config",
    options.loadConfigRuntime ?? (() => import("#omo-sdk-config-runtime")),
    checkRuntime,
    options.onUnexpected,
  )
  return load
}
