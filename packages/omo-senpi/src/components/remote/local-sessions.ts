import { realpath, stat } from "node:fs/promises"
import type { SessionOpenRequest } from "../thread/control/session-host"
import type { ThreadSocketConnect } from "../thread/live-surface-wire"
import type { ThreadHost } from "../thread/tools/ports"
import { errnoReason } from "../thread/worktree/failures"
import { incompleteEngineListing, remoteFailure } from "./codes"
import { localOwner } from "./local-owner"
import { type FindTranscript, parked, refusedAfterListing, transcriptOf } from "./local-transcript"
import { probing, wireFailure, type WireProbe } from "./local-wire"
import { defaultLocalThreadHost, type LocalOpen, openOnThisDevice } from "./sessions-local"
import { localSessionRows } from "./sessions-local-list"
import { localSessionMembers } from "./sessions-local-members"
import type { DeviceRow, RemoteFailure, SessionRow } from "./types"

type Folder = { readonly path: string; readonly dev: bigint; readonly ino: bigint }

/**
 * Whether two paths lead to one folder. The file system decides, not the way they are written: a link, another letter case
 * or a network path can name the same one. A file system that numbers nothing answers 0; there the resolved paths decide.
 */
export async function sameFolder(a: Folder, b: Folder, resolved: (path: string) => Promise<string> = realpath) {
  if (a.ino !== 0n && b.ino !== 0n) return a.dev === b.dev && a.ino === b.ino
  const [one, other] = await Promise.all([resolved(a.path), resolved(b.path)])
  return one === other
}

/**
 * Why a session that runs in `cwd` is not answered to a caller who names `workspace`: the engine keeps it where it runs,
 * so his first message would go there.
 */
async function runsElsewhere(session: string, cwd: string, workspace: string): Promise<RemoteFailure | undefined> {
  const unusable = (reason: string, details = {}) =>
    remoteFailure(
      "invalid_arguments",
      `Folder ${workspace} cannot be used (${reason}).`,
      "Name a folder you can open.",
      {
        details: { reason, path: workspace, ...details },
      },
    )
  const elsewhere = remoteFailure(
    "invalid_arguments",
    `Session ${session} runs in another folder, ${cwd}; it stays there.`,
    "Call this again without workspace to use it where it runs, or close it first.",
    { details: { reason: "session_running_elsewhere", cwd } },
  )
  const look = async (path: string) => Object.assign(await stat(path, { bigint: true }), { path })
  try {
    const named = await look(workspace)
    if (!named.isDirectory()) return unusable("not_a_directory")
    // Its own folder can be gone while it runs. The one named exists, so it is another.
    const own = await look(cwd).catch(() => undefined)
    return own !== undefined && (await sameFolder(named, own)) ? undefined : elsewhere
  } catch (error) {
    const errno = error instanceof Error && "code" in error ? String(error.code) : "unknown"
    return unusable(errnoReason(error) ?? "folder_unreadable", { errno })
  }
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
