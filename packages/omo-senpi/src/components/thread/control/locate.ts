import type { ThreadToolResult } from "../contracts"
import { workspaceEntries } from "../addressing"
import { principalOf } from "../address/principal"
import { resolve } from "../address/lazy"
import { createRelayControl } from "../remote/lazy-ops"
import type { RemoteSessionRow } from "../remote/ports"
import { refusal } from "../refusal-texts"
import { addressBook, failureResult, sendBookFor, targetSession } from "../tools/internals"
import type { ThreadHostView, ThreadToolSurfaceOptions } from "../tools/ports"
import { type ControlWait, NO_WAIT, waitedControl } from "./control-wait"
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
  /** The caller's wait (slice T1b): the address read under it, and every port call of the control it answers. */
  wait: ControlWait = NO_WAIT,
): Promise<LocatedControl> {
  // Decision 0027: the entries are the ones a send resolves against, session files no engine runs included, so every
  // tool finds the thread a send finds. A thread id no device lists gets the per-device probe (A4.3.3, #13215): a
  // session another device holds but runs nowhere is its ended row, so it answers not_live there as here.
  const localFor = sendBookFor(options, current)
  const entries = localFor(address)
  const resolved = await wait.read(() =>
    resolve(
      { remote: options.remote, workspace: options.callerWorkspaceRoot(), book: localFor },
      address,
      {
        operation: "control",
        principal: principalOf(callerId),
        scope: { all_scope: allScope },
        probe: true,
        need: "online",
      },
    ),
  )
  // Every refusal here comes before any check that would change something, so none is the outcome of a key (#14323).
  if (resolved.kind === "error") return { kind: "error", result: unacted({ kind: "error", error: resolved }) }
  if (resolved.holder.kind === "device" && options.remote !== undefined) {
    const row = resolved.holder.row
    return notLiveRow(row) ?? { kind: "control", control: waitedControl(createRelayControl(options.remote, row), wait), row }
  }
  const session = targetSession(current, resolved.id)
  if (session === undefined) {
    // A thread whose endpoint answered but was refused for its host's identity is not ended: the refusal is the answer.
    const refusal = addressBook(options, current).find((entry) => entry.thread_id === resolved.id)?.identity_refusal
    if (refusal !== undefined) throw refusal
    return { kind: "not_live", thread_id: resolved.id, title: resolved.entry.name }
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
    control: waitedControl(
      createLocalControl(options, session, resolved.id, resolved.entry.name, () =>
        allScope === true ? entries : workspaceEntries(entries, options.callerWorkspaceRoot()),
      ),
      wait,
    ),
  }
}
