// Entry of `omo-ai/sdk` (first-party design 4.1): the omo SDK root with the launcher library's cores this package
// ships, each built on its namespace's first call; importing the entry opens, reads and starts nothing.
import { assembleScriptOmoSdk } from "../omo-senpi/src/components/omo-sdk/assembly.ts"
import { publicOptions } from "../omo-senpi/src/components/omo-sdk/public-options.ts"
import type { OmoSdk, PublicOmoSdkOptions } from "../omo-senpi/src/components/omo-sdk/options.ts"
import { installCore } from "./bin/lib/sdk-install.js"
import { loadPluginAccountRuntime, loadPluginConfigRuntime, loadPluginCustodyRuntime } from "./sdk-config-runtime.ts"

export type * from "../omo-senpi/src/components/omo-sdk/index.ts"

// Set by script/build-remote-sdk.ts: the published bundle loads the config core (#15737), the account calls (A1b) and
// the credential hand-over (A1d) from the package's plugin/.
declare const OMO_SDK_SCRIPT_BUNDLE: boolean | undefined
const bundled = typeof OMO_SDK_SCRIPT_BUNDLE === "boolean" && OMO_SDK_SCRIPT_BUNDLE

export function createOmoSdk(options: PublicOmoSdkOptions = {}): OmoSdk {
  return assembleScriptOmoSdk(publicOptions(options), {
    ...(bundled
      ? {
          loadConfigRuntime: loadPluginConfigRuntime,
          loadAccountRuntime: loadPluginAccountRuntime,
          loadCustodyRuntime: loadPluginCustodyRuntime,
        }
      : {}),
    markerEnv: process.env,
    cores: {
      install: async () => installCore(),
      sync: async (context) => (await import("./sdk-sync-core")).deviceSyncCore(context),
    },
    signIn: async (api, request, custody) => (await import("./account-cli.ts")).signInInLauncher(api, request, custody),
  })
}
