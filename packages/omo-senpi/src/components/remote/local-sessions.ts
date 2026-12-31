import { stat } from "node:fs/promises"
import { resolve } from "node:path"
import type { SessionOpenRequest } from "../thread/control/session-host"
import type { ThreadSocketConnect } from "../thread/live-surface-wire"
import type { ThreadHost } from "../thread/tools/ports"
import { incompleteEngineListing, remoteFailure } from "./codes"
import { localOwner } from "./local-owner"
import { type FindTranscript, parked, refusedAfterListing, transcriptOf } from "./local-transcript"
import { probing, wireFailure, type WireProbe } from "./local-wire"
import { defaultLocalThreadHost, type LocalOpen, openOnThisDevice } from "./sessions-local"
import { localSessionRows } from "./sessions-local-list"
import { localSessionMembers } from "./sessions-local-members"
import type { DeviceRow, RemoteFailure, SessionRow } from "./types"

const statOf = (path: string) => stat(path, { bigint: true }).catch(() => undefined)

/**
 * Why a session that runs in `cwd` is not answered to a caller who names `workspace`: the engine keeps it where it runs,
 * so his first message would go there. The folder decides, not the way it is written: a link, another letter case or a
 * network path can name the same one.
 */
async function runsElsewhere(session: string, cwd: string, workspace: string): Promise<RemoteFailure | undefined> {
  const [named, own] = await Promise.all([statOf(workspace), statOf(cwd)])
  if (named === undefined || !named.isDirectory()) {
    const reason = named === undefined ? "folder_missing" : "not_a_directory"
    return remoteFailure(
      "invalid_arguments",
      `Folder ${workspace} cannot be used (${reason}).`,
      "Name a folder that exists.",
      {
        details: { reason, path: workspace },
      },
    )
  }
  if (resolve(workspace) === resolve(cwd) || (named.dev === own?.dev && named.ino === own.ino)) return undefined
  return remoteFailure(
    "invalid_arguments",
    `Session ${session} runs in another folder, ${cwd}; it stays there.`,
    "Call this again without workspace to use it where it runs, or close it first.",
    { details: { reason: "session_running_elsewhere", cwd } },
  )
}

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
