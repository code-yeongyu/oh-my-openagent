import { launchCarriedPrivateTable } from "../../memory/desktop-sync/launchClassification"
import { failure } from "../access"
import type { ConfigApi, ConfigContext, ConfigPorts } from "../config"
import { ok, type OmoResult, refused } from "../result"
import type { UnexpectedPort } from "../unexpected-port"
import { type CheckedConfigRuntime, configRuntimeAccess } from "./config-runtime-file"
import type { RuntimeFileLoaders } from "./runtime-file"
import { isFailure } from "./thread-runtime-file"

// The SDK root's config namespace shell: the config ports' wiring and the answer of each call; the config core with its
// routing, catalog and model-chain code, config.edit's and config.revert's writes and the production file-system port
// are the config runtime file's, loaded on the first config call.

async function guarded<T>(run: () => OmoResult<T> | Promise<OmoResult<T>>): Promise<OmoResult<T>> {
  try {
    return await run()
  } catch (error) {
    return failure(error)
  }
}

/** The config namespace over the config runtime file, loaded on the first config call. */
export function configNamespace(options: {
  readonly cwd: string
  readonly env: Readonly<Record<string, string | undefined>>
  readonly ports?: ConfigPorts
  readonly onUnexpected?: UnexpectedPort
  /** Loads the config runtime file; absent, its import-map specifier (test seam: no module mock, no timer). */
  readonly loadConfigRuntime?: RuntimeFileLoaders["loadConfigRuntime"]
}): ConfigApi {
  const { env } = options
  const loadRuntime = configRuntimeAccess({
    loadConfigRuntime: options.loadConfigRuntime,
    onUnexpected: options.onUnexpected,
  })
  const contextOf = (runtime: CheckedConfigRuntime): ConfigContext => ({
    cwd: options.cwd,
    env,
    files: options.ports?.fileSystem ?? runtime.nodeConfigFiles(),
    engineVersion: options.ports?.engineVersion ?? runtime.installedEngineVersion,
    currentSession:
      options.ports?.currentSession ??
      (() => env["PI_SESSION_FILE"]?.trim() || env["PI_SESSION_ID"]?.trim() || undefined),
    desktopLaunch: options.ports?.desktopLaunch ?? launchCarriedPrivateTable,
  })
  const run = async <T>(
    call: (runtime: CheckedConfigRuntime, context: ConfigContext) => OmoResult<T> | Promise<OmoResult<T>>,
  ): Promise<OmoResult<T>> => {
    const runtime = await loadRuntime()
    // The loader's refusal is internal_error, a code every config call answers.
    if (isFailure(runtime)) return runtime as OmoResult<T>
    return guarded(() => call(runtime, contextOf(runtime)))
  }
  return {
    status: () => run((runtime, context) => ok(runtime.configStatus(context))),
    explain: (explainOptions) => run((runtime, context) => runtime.explainConfig(context, explainOptions.path)),
    check: (checkOptions) => run((runtime, context) => runtime.checkPolicy(context, checkOptions)),
    modelSwaps: (swapOptions = {}) =>
      run((runtime, context) => {
        const file = runtime.sessionFileFor(swapOptions.session, context)
        return file === undefined
          ? refused(
              "session_not_found",
              "no session record was found",
              "pass { session } as a session file path or id, or run inside a session",
            )
          : ok(runtime.readModelSwaps(file, context.files))
      }),
    edit: (editOptions) => run((runtime, context) => runtime.editConfig(context, editOptions)),
    revert: (revertOptions) => run((runtime, context) => runtime.revertConfig(context, revertOptions?.receipt)),
  }
}
