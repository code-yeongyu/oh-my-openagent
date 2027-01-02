import type { TranscriptLookup } from "../thread/wake/find-transcript"
import { nextActionFor, remoteFailure } from "./codes"
import type { RemoteFailure } from "./types"

/** The transcript a durable id names on this device (`findTranscript` over the engine's sessions directory). */
export type FindTranscript = (durableId: string) => TranscriptLookup

/** The session's transcript, when it may be opened again. */
export type Reopenable = Extract<TranscriptLookup, { readonly kind: "found" }>

const notHeld = (device: string, session: string): RemoteFailure =>
  remoteFailure(
    "not_found",
    `Device ${device} holds no session ${session}.`,
    "Call sessions.list or sessions.resolve for the session's current handle.",
    { details: { kind: "session", device } },
  )

/** What a session no endpoint of this device lists is, judged by its transcript: a file to open again, or why not. */
export function transcriptOf(
  find: FindTranscript | undefined,
  device: string,
  session: string,
): Reopenable | RemoteFailure {
  const target = find?.(session) ?? { kind: "gone" }
  switch (target.kind) {
    case "gone":
      return notHeld(device, session)
    case "unreadable":
      return remoteFailure(
        "device_unavailable",
        `Device ${device} could not read every transcript, so it cannot say whether session ${session} exists.`,
        "Retry the request. If it repeats, check that omo's sessions directory can be read.",
        { details: { device, reason: "transcripts_unreadable" } },
      )
    case "ambiguous":
      return remoteFailure(
        "ambiguous_target",
        `Device ${device} holds several transcripts of session ${session}.`,
        nextActionFor("ambiguous_target"),
        { details: { kind: "session", device, count: target.session_paths.length } },
      )
    case "found": {
      if (target.retired !== undefined)
        return remoteFailure("target_retired", `Session ${session} is retired.`, nextActionFor("target_retired"), {
          details: { device },
        })
      if (target.session_kind !== "interactive")
        return remoteFailure(
          "not_resumable",
          `Session ${session} ran for a task and is not opened again.`,
          nextActionFor("not_resumable"),
          { details: { device, reason: "not_interactive", session_kind: target.session_kind } },
        )
      return target
    }
    default:
      return target satisfies never
  }
}

/** The answer of every member but open to a session its engine parked: it exists, and nothing runs it now. */
export const parked = (device: string, session: string): RemoteFailure =>
  remoteFailure(
    "not_resumable",
    `Session ${session} is parked: its transcript is on device ${device} and no engine runs it.`,
    "Call sessions.open with this device and session, then retry.",
    { details: { device, reason: "parked" } },
  )

/**
 * The answer to a refusal of a session that this very lookup found listed: its transcript decides. With none the session
 * is a new one that starts or ends just now, so one refusal does not prove that it is gone.
 */
export function refusedAfterListing(find: FindTranscript | undefined, device: string, session: string): RemoteFailure {
  const transcript = transcriptOf(find, device, session)
  if (transcript.kind === "found") return parked(device, session)
  if (transcript.code !== "not_found") return transcript
  return remoteFailure(
    "device_unavailable",
    `Session ${session} was listed on device ${device} and refused a moment later.`,
    "Retry the request.",
    { details: { device, reason: "session_changing" } },
  )
}
