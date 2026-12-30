// Entry of `omo-ai/sdk` (first-party design 4.1): the omo SDK root with the launcher library's cores this package
// ships, each built on its namespace's first call; importing the entry opens, reads and starts nothing.
import { assembleScriptOmoSdk } from "../omo-senpi/src/components/omo-sdk/assembly.ts"
import { publicOptions } from "../omo-senpi/src/components/omo-sdk/public-options.ts"
import type { OmoSdk, PublicOmoSdkOptions } from "../omo-senpi/src/components/omo-sdk/options.ts"
import { installCore } from "./bin/lib/sdk-install.js"
import { loadDaemonCore } from "./bin/lib/sdk-daemon-entry.js"
import { type RuntimeFileExports, runtimeFileAccess } from "../omo-senpi/src/components/omo-sdk/root/runtime-file.ts"
import type { InProcessSignIn } from "../omo-senpi/src/components/omo-sdk/root/account-sign-in.ts"
import {
  loadPluginAccountRuntime,
  loadPluginConfigRuntime,
  loadPluginCustodyRuntime,
  loadPluginSignInRuntime,
} from "./sdk-config-runtime.ts"

export type * from "../omo-senpi/src/components/omo-sdk/index.ts"

// Set by script/build-remote-sdk.ts: the published bundle loads the config core (#15737), the account calls (A1b), the
// in-process sign-in and the credential hand-over (A1d) from the package's plugin/.
declare const OMO_SDK_SCRIPT_BUNDLE: boolean | undefined
const bundled = typeof OMO_SDK_SCRIPT_BUNDLE === "boolean" && OMO_SDK_SCRIPT_BUNDLE

// The bundle's sign-in is the plugin's sign-in file under the root's stamp check: a file that is missing or from another
// build answers the root's typed refusal (internal_error, details.file signIn) and the sign-in never runs.
const pluginSignIn = (): InProcessSignIn => {
  const [load] = runtimeFileAccess(
    "signIn",
    "sign-in",
    loadPluginSignInRuntime,
    (file) =>
      typeof file["signInInLauncher"] === "function"
        ? (file as unknown as RuntimeFileExports["signIn"])
        : "it has no signInInLauncher function",
    undefined,
  )
  return async (api, request, custody) => {
    const file = await load()
    return "kind" in file ? file : file.signInInLauncher(api, request, custody)
  }
}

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
      daemon: loadDaemonCore,
      install: async (context) => installCore(context),
      sync: async (context) => (await import("./sdk-sync-core")).deviceSyncCore(context),
    },
    // Spelled out, not `bundled`: the build folds this expression from its define, so the source branch and the launcher's
    // sign-in graph behind its import never reach the bundle.
    signIn:
      typeof OMO_SDK_SCRIPT_BUNDLE === "boolean" && OMO_SDK_SCRIPT_BUNDLE
        ? pluginSignIn()
        : async (api, request, custody) => (await import("./account-cli.ts")).signInInLauncher(api, request, custody),
  })
}
