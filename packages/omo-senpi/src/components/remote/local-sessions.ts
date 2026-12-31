import type { SessionOpenRequest } from "../thread/control/session-host"
import type { ThreadSocketConnect } from "../thread/live-surface-wire"
import type { ThreadHost } from "../thread/tools/ports"
import { incompleteEngineListing } from "./codes"
import { localOwner } from "./local-owner"
import { type FindTranscript, parked, transcriptOf } from "./local-transcript"
import { probing, wireFailure, type WireProbe } from "./local-wire"
import { defaultLocalThreadHost, type LocalOpen, openOnThisDevice } from "./sessions-local"
import { localSessionRows } from "./sessions-local-list"
import { localSessionMembers } from "./sessions-local-members"
import type { DeviceRow, RemoteFailure, SessionRow } from "./types"

/**
 * This device's engine as the client reaches it (#13787): the device service's listing does not carry
 * the asking device's sessions and its relay cannot route to that device, so they are listed, opened and driven here.
 * It opens sockets, so it stays out of `omo remote`'s local-only graph (#13440): a caller outside that graph injects
 * `createLocalSessions()` as RemoteClientDeps.localSessions. `hostOn` is the endpoint, the engine's own by default.
 */
export const createLocalSessions = (
  hostOn: (connect: ThreadSocketConnect) => Promise<ThreadHost> = defaultLocalThreadHost,
  { ownDevice = false, transcripts }: { readonly ownDevice?: boolean; readonly transcripts?: FindTranscript } = {},
) => ({
  rows: (self: DeviceRow, onEndpoint?: (rows: () => readonly SessionRow[]) => void) =>
    localSessionRows(hostOn, self, onEndpoint),
  open: (self: string, request: SessionOpenRequest) => openOnThisDevice(hostOn, self, request),
  /** Why no endpoint of this device lists the session: parked, or not here at all. */
  missing: (self: string, session: string): RemoteFailure => {
    const transcript = transcriptOf(transcripts, self, session)
    return transcript.kind === "found" ? parked(self, session) : transcript
  },
  /** Opens the session a durable id names again; a session that runs already is answered as it is. */
  reopen: async (self: string, session: string): Promise<LocalOpen> => {
    const probe: WireProbe = { sent: false }
    try {
      const owner = await localOwner(await hostOn(probing(probe, new Set())), session, { requireOperator: ownDevice })
      if (owner === "listing_incomplete") return incompleteEngineListing(self)
      if (owner !== "not_found") return { kind: "ok", key: session }
    } catch (error) {
      return wireFailure(probe, self, "opened a session", error)
    }
    const transcript = transcriptOf(transcripts, self, session)
    if (transcript.kind !== "found") return transcript
    return await openOnThisDevice(hostOn, self, { sessionPath: transcript.session_path, cwd: transcript.cwd })
  },
  members: localSessionMembers(hostOn, ownDevice, transcripts),
})

export type LocalSessions = ReturnType<typeof createLocalSessions>
