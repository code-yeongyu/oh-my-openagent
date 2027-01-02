// Entry of `omo-ai/remote` (#13413), bundled by script/build-remote-sdk.ts into bin/lib/remote-sdk.generated.js. Its
// declarations are remote-sdk-api.ts's; the engine leg loads lazily from the thread client.
import { AttachClosedError, LocalApiError, remoteClientForPerson } from "../omo-senpi/src/components/remote/index.ts"
import type { OpenRemote } from "./remote-sdk-api.ts"
import { version } from "./package.json" with { type: "json" }

export type * from "./remote-sdk-api.ts"
/** @public */
export {
  /** @public */ canonicalizeThreadHandle,
  /** @public */ describeThread,
  /** @public */ handleOf,
  /** @public */ REMOTE_CODES,
} from "../omo-senpi/src/components/remote/index.ts"

/** @public */
export const openRemote: OpenRemote = ({ stateDir, engine } = {}) => {
  const load = async () =>
    (await import("#omo-thread-client-runtime")).createOwnDevice(engine, { LocalApiError, AttachClosedError })
  let device: ReturnType<typeof load> | undefined
  const local = () => (device ??= load())
  return remoteClientForPerson({
    version,
    stateDir,
    ownDevice: true,
    localSessions: async () => (await local()).sessions,
    localAttach: async (target, signal) => (await local()).attach(target, signal),
    reopenParked: async (...asked) => (await local()).reopenParked(...asked),
  })
}
