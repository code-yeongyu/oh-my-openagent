// Entry of `omo-ai/remote` (#13413), bundled by script/build-remote-sdk.ts into bin/lib/remote-sdk.generated.js. Its
// declarations are remote-sdk-api.ts's; the values come from the remote module's barrel, its only import.
import { remoteClientForPerson } from "../omo-senpi/src/components/remote/index.ts"
import type { OpenRemote } from "./remote-sdk-api.ts"
import packageJson from "./package.json" with { type: "json" }

export type * from "./remote-sdk-api.ts"
/** @public */
export {
  /** @public */ canonicalizeThreadHandle,
  /** @public */ describeThread,
  /** @public */ handleOf,
  /** @public */ REMOTE_CODES,
} from "../omo-senpi/src/components/remote/index.ts"

// This device's operator endpoint leg (#14931), as `omo remote` gives its person client: the thread client sidecar the
// package ships (`plugin/extensions/omo-thread-client.js`, left external by script/build-remote-sdk.ts), loaded only when
// a member reaches a session on this device.
const thisDevice = () => import("#omo-thread-client-runtime")

/** @public */
export const openRemote: OpenRemote = (options = {}) =>
  remoteClientForPerson({
    version: packageJson.version,
    ...options,
    localSessions: async () => {
      const runtime = await thisDevice()
      return runtime.createLocalSessions(async (connect) => runtime.createLiveThreadSurface(undefined, { connect }))
    },
    localAttach: async (target) => await (await thisDevice()).createLocalAttach()(target),
  })
