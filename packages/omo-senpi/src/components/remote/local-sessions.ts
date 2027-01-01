import type { SessionOpenRequest } from "../thread/control/session-host"
import type { ThreadSocketConnect } from "../thread/live-surface-wire"
import type { ThreadHost } from "../thread/tools/ports"
import { incompleteEngineListing, remoteFailure } from "./codes"
import { localOwner } from "./local-owner"
import { type FindTranscript, parked, refusedAfterListing, transcriptOf } from "./local-transcript"
import { probing, wireFailure, type WireProbe } from "./local-wire"
import { runsElsewhere } from "./running-folder"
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
  /** Why this device's engines do not hold the session: parked, or not here at all. `listed`: one of them just did. */
  missing: (self: string, session: string, listed: boolean): RemoteFailure => {
    if (listed) return refusedAfterListing(transcripts, self, session)
    const transcript = transcriptOf(transcripts, self, session)
    return transcript.kind === "found" ? parked(self, session) : transcript
  },
  /** Opens the session a durable id names again; one that runs already is answered as it is, but not for another folder. */
  reopen: async (self: string, session: string, workspace?: string): Promise<LocalOpen> => {
    const probe: WireProbe = { sent: false }
    try {
      const { owner } = await localOwner(() => hostOn(probing(probe, new Set())), session, {
        requireOperator: ownDevice,
      })
      if (owner === "listing_incomplete") return incompleteEngineListing(self)
      if (owner !== "not_found")
        return (
          (workspace === undefined ? undefined : await runsElsewhere(session, owner.cwd, workspace)) ?? {
            kind: "ok",
            key: session,
          }
        )
    } catch (error) {
      return wireFailure(probe, self, "opened a session", error)
    }
    const transcript = transcriptOf(transcripts, self, session)
    if (transcript.kind !== "found") return transcript
    const opened = await openOnThisDevice(hostOn, self, {
      sessionPath: transcript.session_path,
      cwd: workspace ?? transcript.cwd,
    })
    // The engine opens what the file holds by then. Another session's handle is never answered for this one.
    if (opened.kind === "ok" && opened.key !== session)
      return remoteFailure(
        "device_unavailable",
        `The transcript of session ${session} was replaced while it was opened.`,
        "Retry the request.",
        { details: { device: self, reason: "transcript_changed" } },
      )
    // Someone else may have opened it since it was looked for, in another folder. The engine answers with that one.
    if (opened.kind === "ok" && workspace !== undefined && opened.cwd !== undefined)
      return (await runsElsewhere(session, opened.cwd, workspace)) ?? opened
    return opened
  },
  members: localSessionMembers(hostOn, ownDevice, transcripts),
})

export type LocalSessions = ReturnType<typeof createLocalSessions>
