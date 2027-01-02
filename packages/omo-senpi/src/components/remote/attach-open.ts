import { LocalApiError, type RemoteAttach } from "@oh-my-opencode/device-service-core/device-service"
import { idShaped } from "@oh-my-opencode/thread-address-core"
import { type Attachment, createAttachment } from "./attach"
import { type ClientCore, ok, type RemoteClient } from "./client"
import {
  engineErrorCode,
  failureFromError,
  incompleteEngineListing,
  nextActionFor,
  remoteFailure,
  NOT_LISTED,
} from "./codes"
import { DEADLINES, withinDeadline } from "./deadlines"
import { attachAddressed } from "./port/device-service"
import { budget, listingIncomplete, resolveRemoteDevice } from "./resolve"
import { canonicalizeThreadHandle, handleOf } from "./seams"
import type { Opts, R, RemoteFailure, ThreadHandle } from "./types"

/** Opens one session's attach (DeviceService.attach) and waits for its first snapshot, within attachOpen. */
export async function openAttachment(core: ClientCore, thread: ThreadHandle, opts?: Opts): R<Attachment> {
  const parsed = canonicalizeThreadHandle(thread, {})
  if (parsed.kind === "error") return parsed
  const { target } = parsed.value
  if (target.kind !== "device_session")
    return remoteFailure(
      "invalid_arguments",
      `${thread} does not name a session on a device.`,
      "Call sessions.resolve for the thread's handle, then attach to it.",
    )
  if (target.device === "local" && core.deps.localAttach)
    return attachLocal(core, { device: target.device, session: target.session }, opts)
  // The device part through the core's resolver (id > here > name > 6+ id prefix), as every session member resolves it.
  const stage = budget(core.timers, opts, DEADLINES.devices + DEADLINES.sessionsList + DEADLINES.attachOpen)
  const resolved = await resolveRemoteDevice(core, target.device, stage)
  if (resolved.kind === "error") return resolved
  const device = resolved.value.ref.id
  if (resolved.value.row.self && core.deps.ownDevice)
    return attachLocal(core, { device, session: target.session }, stage(DEADLINES.attachOpen))
  // On another device an id-shaped session part is located once by the device, as the thread tools do, so it answers
  // not_found, never unsupported; any other text reaches the device only as the key of the row the device lists it by
  // (its key or durable id), and a miss is judged as the session members judge it: listing_incomplete while the device
  // missed the round, else not_found{session}.
  let session = target.session
  if (!resolved.value.ref.here && !idShaped(target.session)) {
    const listed =
      resolved.value.listed !== undefined
        ? ok(resolved.value.listed)
        : await core.sessionsList({ device }, stage(DEADLINES.sessionsList))
    if (listed.kind === "error") return listed
    const row = listed.value.rows.find(
      (candidate) => candidate.thread === handleOf(device, target.session) || candidate.durable_id === target.session,
    )
    const keyed = row === undefined ? undefined : canonicalizeThreadHandle(row.thread, {})
    if (keyed?.kind !== "ok" || keyed.value.target.kind !== "device_session")
      return (
        listingIncomplete(
          thread,
          listed.value.unanswered.filter((silent) => silent.id === device),
        ) ??
        remoteFailure("not_found", `Device ${device} holds no session ${target.session}.`, nextActionFor("not_found"), {
          details: { kind: "session", device },
        })
      )
    session = keyed.value.target.session
  }
  const addressed = handleOf(device, target.session)
  return attachedWithin(core, addressed, (attach) =>
    core.member(stage(DEADLINES.attachOpen), DEADLINES.attachOpen, false, async (svc) => {
      const self = await svc.thisDevice()
      if (self?.id !== device) return attach(async () => (await attachAddressed(svc, device, session)).attached)
      const local = core.deps.localAttach
      if (!local) return noLocalAttach()
      const listed = await svc.sessions({ device })
      const row = listed.rows.find((candidate) => candidate.session_id === target.session)
      const durableId = row?.durable_id
      if (durableId === undefined)
        throw new LocalApiError("session_not_found", `this device lists no session ${target.session} with a durable id`)
      return attach(() => local({ device, session: target.session, durableId }))
    }),
  )
}

const noLocalAttach = () =>
  remoteFailure(
    "unsupported",
    "This client cannot attach to a session on its own device: it was built without a local attach.",
    "Call attach on a client built with localAttach.",
    { details: { feature: "local_attach" } },
  )

type LocalSession = { readonly device: string; readonly session: string }

function engineAttachFailure(error: unknown, device: string): RemoteFailure {
  if (error instanceof LocalApiError && error.reason === "listing_incomplete") return incompleteEngineListing(device)
  const failure = failureFromError(error, false)
  const code = error instanceof LocalApiError ? engineErrorCode(error.reason) : undefined
  const details = code === undefined ? failure.details : { ...failure.details, engine_code: code }
  return { ...failure, details, message: "This device's engine could not attach the session." }
}

/**
 * This device's engine serves the attach on a connection of its own, so nothing but the client ends it when the client
 * closes: the device service's attaches end with the service connection.
 */
function attachLocal(core: ClientCore, { device, session }: LocalSession, opts: Opts | undefined): R<Attachment> {
  const local = core.deps.localAttach
  if (local === undefined) return Promise.resolve(noLocalAttach())
  const opening = new AbortController()
  const signal = opts?.signal === undefined ? core.closed : AbortSignal.any([core.closed, opts.signal])
  const open = async (): Promise<RemoteAttach> => {
    const attached = await local({ device, session, durableId: session }, opening.signal)
    const release = (): void => void attached.detach().catch(() => undefined)
    core.closed.addEventListener("abort", release, { once: true })
    void attached.detached.then(() => core.closed.removeEventListener("abort", release))
    return attached
  }
  return attachedWithin(
    core,
    handleOf(device, session),
    (attach) =>
      withinDeadline(core.timers, { ...opts, signal }, DEADLINES.attachOpen, false, () =>
        attach(open).catch(async (error: unknown) => {
          if (!(error instanceof LocalApiError && error.code === "session_not_found"))
            return engineAttachFailure(error, device)
          const local = await core.localSessions()
          return local?.missing(device, session, error.reason !== NOT_LISTED) ?? engineAttachFailure(error, device)
        }),
      ),
    opening,
  )
}

type Attaching = (open: () => Promise<RemoteAttach>) => R<Attachment>

// Both transports own the connection until the snapshot arrives. A late open still belongs to this call.
async function attachedWithin(
  core: ClientCore,
  thread: ThreadHandle,
  run: (attach: Attaching) => R<Attachment>,
  opening?: AbortController,
): R<Attachment> {
  let opened: RemoteAttach | undefined
  let abandoned = false
  const outcome = await run(async (open) => {
    const attached = await open()
    opened = attached
    if (abandoned) await attached.detach()
    await attached.snapshot
    if (abandoned) return remoteFailure("cancelled", "The attach ended.", nextActionFor("cancelled"))
    return ok(createAttachment(core, attached, thread))
  })
  if (outcome.kind === "error") {
    abandoned = true
    opening?.abort()
    void opened?.detach().catch(() => undefined)
  }
  return outcome
}

/** `attach`: one session's live attach, its snapshot, records, pending UI requests and their answers. */
export function attachMember(core: ClientCore): RemoteClient["attach"] {
  return async (thread, opts) => {
    const opened = await openAttachment(core, thread, opts)
    return opened.kind === "error" ? opened : ok(opened.value.handle)
  }
}
