import { failed as fail, type Failed as Failure } from "../errors"
import type { CommandResult } from "../../remote/index"
import { accountState } from "../address/account"
import { READ_UNCERTAIN } from "./outcome"
import {
  type AliasError,
  type AliasHolder,
  type JsonObject,
  type RemoteSessionRow,
  type RemoteThreadSurface,
} from "./ports"

/** A5: the relay is paid only; on any other plan the remote path answers this, never a silent failure or a queue. */
export async function remoteAvailable(remote: RemoteThreadSurface): Promise<Failure | undefined> {
  const ready = await remoteReady(remote)
  return "kind" in ready ? ready : undefined
}

// A relay state that is neither connected nor one of the typed causes below: what turns it back on.
const RELAY_STATE_NEXT: Readonly<Record<string, string>> = {
  disabled: "Turn remote sessions on (omo remote enable), then retry.",
  not_configured: "Set up remote sessions on this device (omo remote bootstrap), then retry.",
  keychain_locked: "Unlock the system keychain, then retry.",
  update_required: "Update omo and its device service, then retry.",
}

// omo#15863: the device service asks for sign-in for one of several reasons (omo-relay-daemon #1031), and only one of
// them is a new login: a service that holds no device for a signed-in account needs the keys handed over again.
const SIGN_IN_CAUSES: Readonly<Record<string, { readonly why: string; readonly next: string }>> = {
  not_adopted: {
    why: "its device service holds no device for the account omo is signed in to (not_adopted)",
    next: "Hand this device's sign-in to the device service again (omo remote bootstrap), then retry; omo account show tells whether omo itself is signed in.",
  },
  device_revoked: {
    why: "this device was removed from the account (device_revoked)",
    next: "Sign in again on this device, replacing it (omo login --replace), then retry.",
  },
  reauth_required: {
    why: "the account service asks this device to sign in again (reauth_required)",
    next: "Sign in again (omo login), then retry.",
  },
}

function signInRequired(reason: string | undefined): Failure {
  const cause = reason === undefined ? undefined : SIGN_IN_CAUSES[reason]
  if (cause === undefined)
    return fail(
      "signed_out",
      "This device's device service asks for sign-in (sign_in_required) and did not say why, so it reaches no other device.",
      "Run omo account show: if omo is signed out, sign in (omo login); if it is signed in, hand the sign-in to the device service again (omo remote bootstrap). Then retry.",
      { state: "sign_in_required" },
    )
  return fail("signed_out", `This device's device service reaches no other device: ${cause.why}.`, cause.next, {
    state: "sign_in_required",
    sign_in_reason: reason,
  })
}

/**
 * remoteAvailable, and on a connected relay this device's account id, read in the same status round. A refusal names
 * its cause (#15689): no device service that answers is device_service_unavailable, a signed-out device signed_out, a
 * plan without the relay relay_requires_paid_plan; any other relay state is device_unavailable naming that state.
 */
export async function remoteReady(
  remote: RemoteThreadSurface,
): Promise<Failure | { readonly here: string | null; readonly heldHere?: true }> {
  const status = await accountState(remote.client)
  if ("kind" in status)
    return fail(
      "device_service_unavailable",
      "This device's device service is not reachable.",
      "Install or start the device service, then retry.",
      // No device service at all (none, or a setup that failed) is "not set up" (no state); a service that answers with a
      // failure is an outage.
      status.details?.["reason"] === "service_not_installed" || status.details?.["reason"] === "service_setup_failed"
        ? { reason: status.message }
        : { reason: status.message, state: "unreachable" },
    )
  const state = status.state
  if (state === "plan_required")
    return fail(
      "relay_requires_paid_plan",
      "Reaching sessions on other devices needs a paid plan; this account's plan has no relay.",
      "Upgrade the plan to use other devices, or work with threads on this device.",
    )
  if (state === "sign_in_required") return signInRequired(status.signInReason)
  if (state === "signed_out")
    return fail(
      "signed_out",
      `This device is not signed in to the account (${state}), so its device service reaches no other device.`,
      "Sign in (omo login), then retry.",
      { state },
    )
  // #15128 (relay daemon #1548): other devices' answers wait on THIS device for its relay stream pairs. The relay is
  // connected and a device whose pair is ready still answers, so the call goes on; a device that does not answer is then
  // this device's cause (`local_relay_not_ready`, address/refusals.ts), never a slow peer.
  if (state === "service_degraded" && status.detail === "streams_not_ready")
    return { here: status.here, heldHere: true }
  if (state !== "connected")
    return fail(
      "device_unavailable",
      `Other devices are not reachable from this device right now (${state}).`,
      RELAY_STATE_NEXT[state] ?? "Wait for the device service to connect, then retry.",
      { state },
    )
  return { here: status.here }
}

/** An alias holder as a failure names it: the thread to pass back, and its device. */
export function holderDetails(holder: AliasHolder): { readonly thread: string; readonly device: string } {
  return { thread: holder.session_id, device: holder.device }
}

export function aliasFailure(error: AliasError): Failure {
  if (error.code === "alias_taken")
    return fail(
      "alias_taken",
      error.message,
      "Choose another alias; the holder is named in details.",
      error.details?.holder === undefined ? undefined : { holder: holderDetails(error.details.holder) },
    )
  if (error.code === "alias_invalid")
    return fail("invalid_arguments", error.message, "Use 1-64 visible characters that do not look like a session id.", {
      reason: error.details?.reason,
    })
  if (error.code === "alias_not_found")
    return fail(
      "not_found",
      error.message,
      "Call thread_list (tool.thread_list() in an eval cell) to see the threads and their aliases.",
    )
  return fail("device_unavailable", error.message, "Retry when the account service is reachable.", {
    reason: error.details?.reason,
  })
}

/**
 * The engine's reply payload. The device service hands back senpi's whole response envelope
 * (`{type: "response", command, success, data}`), and every field a tool reads lives under `data`.
 */
export function replyData(response: JsonObject): JsonObject {
  const data = response["data"]
  return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as JsonObject) : {}
}

export const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The joined text of a transcript message entry, or undefined for anything that is not one. */
export const entryTextOf = (entry: JsonObject): string | undefined => {
  const message = isRecord(entry["message"]) ? entry["message"] : entry["role"] !== undefined ? entry : undefined
  if (message === undefined) return undefined
  const content = message["content"]
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return undefined
  const texts: string[] = []
  for (const part of content)
    if (isRecord(part) && part["type"] === "text" && typeof part["text"] === "string") texts.push(part["text"])
  return texts.length > 0 ? texts.join("") : undefined
}

/** Whether a transcript entry is a user message, in either stored shape. */
export const isUserEntry = (entry: JsonObject): boolean => {
  const message = isRecord(entry["message"]) ? entry["message"] : entry
  return message["role"] === "user"
}

/** The client message id senpi stamped on a stored user entry (`clientMessageId` on the message), if any. */
export const entryClientMessageIdOf = (entry: JsonObject): string | undefined => {
  const message = isRecord(entry["message"]) ? entry["message"] : entry
  const id = message["clientMessageId"]
  return typeof id === "string" && id !== "" ? id : undefined
}

/**
 * The matches that can anchor a send's turn. The user entry carrying the send's own client message id wins outright:
 * senpi stores it on the entry it admits, whatever text a prompt template or skill expansion stored (#13272 review).
 * An engine that stored no such id falls back to text: exact first, else entries containing it.
 */
export const anchorMatches = (entries: readonly JsonObject[], text: string, clientMessageId?: string): number[] => {
  if (clientMessageId !== undefined) {
    for (let index = 0; index < entries.length; index++)
      if (isUserEntry(entries[index]) && entryClientMessageIdOf(entries[index]) === clientMessageId) return [index]
  }
  const exact: number[] = []
  const contained: number[] = []
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]
    if (!isUserEntry(entry)) continue
    const entryText = entryTextOf(entry)
    if (entryText === undefined) continue
    if (entryText === text) exact.push(index)
    else if (entryText.includes(text)) contained.push(index)
  }
  return exact.length > 0 ? exact : contained
}
