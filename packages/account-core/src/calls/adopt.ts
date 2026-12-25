import { type Credentials, credentialSchema } from "../protocol"
import { type DeviceServiceHandoff, type Session, SessionEnded } from "../session"
import { handOverSignIn } from "../hand-over-sign-in"
import { type Audited, audited, type CustodyLog } from "./custody-log"
import { type CallOutcome, ok, refusedWith } from "./outcome"

// account.adopt (security design 5.3, slice A1d): a sign-in another process of ours hands over, read once from a handle
// the caller opened, never from an argument or the environment. Today's rules (`omo account adopt`) stay: another device
// already signed in is a conflict unless replace; a stored credential of the same device with a later expiry is kept.
// The answer names the device and the storage; the credential is never part of it.

type Device = { readonly id: string; readonly name: string }

export type AdoptDependencies = {
  /** Reads the handed-over credential's text, once. */
  readonly read: () => Promise<string>
  readonly session: Pick<Session, "update" | "discard" | "clearSignedOutMarker" | "accessSnapshot">
  readonly store: { readonly write: (value: Credentials) => Promise<void> }
  /** Which keychain the sign-in now lives in (calls/store.ts storeOf). */
  readonly storage: () => "omo" | "login"
  readonly deviceService?: Pick<DeviceServiceHandoff, "adopt">
  /** The custody log (security design 8.2). */
  readonly custody?: CustodyLog
}

export type AdoptRefusal =
  { readonly code: "invalid_credential" } | { readonly code: "conflict"; readonly device: Device }

export type Adopted = Audited<{ readonly device: Device; readonly storage: "omo" | "login" }>

const deviceOf = (value: Credentials): Device => ({ id: value.device.id, name: value.device.name })

// Local recovery markers are this device's own state, never input to a fresh adoption.
function parseCredential(text: string): Credentials | null {
  try {
    const parsed = credentialSchema.safeParse(JSON.parse(text))
    if (!parsed.success) return null
    const { refreshState: _state, refreshAttempt: _attempt, ...credentials } = parsed.data
    return credentials
  } catch {
    return null
  }
}

const keepsCurrent = (current: Credentials, incoming: Credentials): boolean =>
  current.device.id === incoming.device.id &&
  current.refreshState !== "uncertain" &&
  Date.parse(current.accessTokenExpiresAt) > Date.parse(incoming.accessTokenExpiresAt)

async function adopt(
  deps: AdoptDependencies,
  incoming: Credentials,
  replace: boolean,
): Promise<CallOutcome<{ readonly device: Device; readonly storage: "omo" | "login" }, AdoptRefusal>> {
  const result = await deps.session.update(
    async (current): Promise<{ readonly conflict: Device } | { readonly adopted: Credentials }> => {
      if (current !== null && current.device.id !== incoming.device.id && !replace)
        return { conflict: deviceOf(current) }
      if (current !== null && current.device.id !== incoming.device.id) await deps.session.discard(current, "replaced")
      const kept = current !== null && keepsCurrent(current, incoming)
      if (!kept) await deps.store.write(incoming)
      await deps.session.clearSignedOutMarker()
      return { adopted: kept && current !== null ? current : incoming }
    },
    { replaceInvalid: replace },
  )
  if ("conflict" in result) return refusedWith({ code: "conflict" as const, device: result.conflict })
  // After the marker is gone: the keys go to this device's service as `omo account adopt`'s do.
  if (
    deps.deviceService !== undefined &&
    (await handOverSignIn(deps.deviceService, deps.session, result.adopted)) === "signed_out"
  )
    throw new SessionEnded("another process signed this device out during the hand-over", false, "signed_out")
  return ok({ device: deviceOf(incoming), storage: deps.storage() })
}

export async function accountAdopt(
  deps: AdoptDependencies,
  input: { readonly replace?: boolean },
): Promise<CallOutcome<Adopted, AdoptRefusal>> {
  // A handle that cannot be read is the caller's input, refused like one that holds no credential.
  const incoming = parseCredential(await deps.read().catch(() => ""))
  // Input that is not a credential is refused at the core's own boundary: one terminal record, nothing touched.
  if (incoming === null) {
    await deps.custody?.refused("account.adopt", "invalid_credential").catch(() => false)
    return refusedWith({ code: "invalid_credential" as const })
  }
  return audited(deps.custody, "account.adopt", () => adopt(deps, incoming, input.replace === true))
}
