import type { ThreadToolResult } from "../contracts"
import { workspaceEntries } from "../addressing"
import { principalOf } from "../address/principal"
import { resolve } from "../address/lazy"
import { createRelayControl } from "../remote/lazy-ops"
import type { RemoteSessionRow } from "../remote/ports"
import { refusal } from "../refusal-texts"
import { addressBook, failureResult, sendBookFor, targetSession } from "../tools/internals"
import type { ThreadHostView, ThreadToolSurfaceOptions } from "../tools/ports"
import { createLocalControl } from "./local-control"
import { notLiveRow, type NotLive } from "./not-live"
import type { SessionControl } from "./port"
import { unacted } from "./unacted"

export type LocatedControl =
  | { readonly kind: "control"; readonly control: SessionControl; readonly row?: RemoteSessionRow }
  | NotLive
  | { readonly kind: "error"; readonly result: ThreadToolResult }

/**
 * The only place a control tool reads the device: an address resolved through this device's address book and the
 * account (`resolveAddress`, which takes `<device>/<thread>` too) becomes the control of the thread it names, over this
 * device's endpoint or over the other device's relay. A device found offline refuses there (A3: nothing is queued),
 * before any check that would change something.
 */
export async function locateControl(
  options: ThreadToolSurfaceOptions,
  current: ThreadHostView,
  address: string,
  allScope: boolean | undefined,
  callerId: string,
  purpose: "control" | "read" = "control",
): Promise<LocatedControl> {
  // Decision 0027: the entries are the ones a send resolves against, session files no engine runs included, so every
  // tool finds the thread a send finds. A thread id no device lists gets the per-device probe (A4.3.3, #13215): a
  // session another device holds but runs nowhere is its ended row, so it answers as ended there as here.
  const localFor = sendBookFor(options, current)
  const entries = localFor(address)
  const sources = { remote: options.remote, workspace: options.callerWorkspaceRoot(), book: localFor }
  const request = {
    operation: "control",
    principal: principalOf(callerId),
    scope: { all_scope: allScope },
    probe: true,
    need: "online",
    ...(options.sessionFileApprovesHere === true ? { file_here: "local" as const } : {}),
  } as const
  let resolved = await resolve(sources, address, request)
  // #17115: only a read of an exact local id can use the transcript when the relay is unavailable.
  // Reapply caller and scope checks. Known holder conflicts (#15246) and mutations keep the account decision.
  if (
    purpose === "read" &&
    resolved.kind === "error" &&
    resolved.code === "device_unavailable" &&
    entries.some((entry) => entry.thread_id === address && entry.status === "resumable")
  ) {
    const local = await resolve({ ...sources, remote: undefined }, address, request)
    if (local.kind === "ok" && local.id === address) resolved = local
  }
  // Every refusal here comes before any check that would change something, so none is the outcome of a key (#14323).
  if (resolved.kind === "error") return { kind: "error", result: unacted({ kind: "error", error: resolved }) }
  if (resolved.holder.kind === "device" && options.remote !== undefined) {
    const row = resolved.holder.row
    return (
      notLiveRow(row) ?? { kind: "control", control: createRelayControl(options.remote, row, options.waitTimers), row }
    )
  }
  const session = targetSession(current, resolved.id)
  if (session === undefined) {
    // A thread whose endpoint answered but was refused for its host's identity is not ended: the refusal is the answer.
    const refusal = addressBook(options, current).find((entry) => entry.thread_id === resolved.id)?.identity_refusal
    if (refusal !== undefined) throw refusal
    return { kind: "ended", thread_id: resolved.id, title: resolved.entry.name }
  }
  if (session.status === "opening")
    return {
      kind: "error",
      result: unacted(
        failureResult(
          refusal(
            "control.thread_opening",
            { thread: resolved.id },
            { thread: resolved.id, reason: "session_opening" },
          ),
        ),
      ),
    }
  return {
    kind: "control",
    control: createLocalControl(options, session, resolved.id, resolved.entry.name, () =>
      allScope === true ? entries : workspaceEntries(entries, options.callerWorkspaceRoot()),
    ),
  }
}
