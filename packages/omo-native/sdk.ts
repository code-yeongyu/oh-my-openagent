// Entry of `omo-ai/sdk` (first-party design 4.1): the omo SDK root with the launcher library's cores this package
// ships, each built on its namespace's first call; importing the entry opens, reads and starts nothing.
import { assembleOmoSdk, refuseCallerOptions } from "../omo-senpi/src/components/omo-sdk/assembly.ts"
import type { OmoSdk, PublicOmoSdkOptions } from "../omo-senpi/src/components/omo-sdk/options.ts"
import { installCore } from "./bin/lib/sdk-install.js"

export type * from "../omo-senpi/src/components/omo-sdk/index.ts"

export function createOmoSdk(options: PublicOmoSdkOptions = {}): OmoSdk {
  refuseCallerOptions(options)
  return assembleOmoSdk(options, {
    cores: {
      install: async () => installCore(),
      sync: async (context) => (await import("./sdk-sync-core")).deviceSyncCore(context),
    },
  })
}
