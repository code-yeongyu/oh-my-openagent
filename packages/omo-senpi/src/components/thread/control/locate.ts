import type { ThreadToolResult } from "../contracts"
import { escapeForDisplay } from "@oh-my-opencode/utils/escape-for-display"
import { workspaceEntries } from "../addressing"
import { resolveAddress } from "../address/lazy"
import { rowKey } from "@oh-my-opencode/thread-address-core"
import { createRelayControl } from "../remote/lazy-ops"
import type { RemoteSessionRow } from "../remote/ports"
import { addressBook, failure, sendBookFor, targetSession } from "../tools/internals"
import type { ThreadHostView, ThreadToolSurfaceOptions } from "../tools/ports"
import { createLocalControl } from "./local-control"
import type { SessionControl } from "./port"
import { unacted } from "./unacted"

export type LocatedControl =
  | { readonly kind: "control"; readonly control: SessionControl; readonly row?: RemoteSessionRow }
  /** The address names a thread no engine holds live: its session file here, or an ended session on another device. */
  | {
      readonly kind: "not_live"
      readonly thread_id: string
      readonly title: string
      readonly device?: string
      /** The ended row of a session another device holds; a read reopens it there (omo#14799). */
      readonly row?: RemoteSessionRow
    }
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
): Promise<LocatedControl> {
  // Decision 0027: the entries are the ones a send resolves against, session files no engine runs included, so every
  // tool finds the thread a send finds. A thread id no device lists gets the per-device probe (A4.3.3, #13215): a
  // session another device holds but runs nowhere is its ended row, so it answers not_live there as here.
  const localFor = sendBookFor(options, current)
  const entries = localFor(address)
  const resolved = await resolveAddress(
    { remote: options.remote, callerWorkspaceRoot: options.callerWorkspaceRoot(), local: entries, localFor, callerId },
    address,
    { all_scope: allScope, probe: true, need: "online" },
  )
  // Every refusal here comes before any check that would change something, so none is the outcome of a key (#14323).
  if (resolved.kind === "error") return { kind: "error", result: unacted({ kind: "error", error: resolved }) }
  if (resolved.where.kind === "device" && options.remote !== undefined) {
    const row = resolved.where.row
    if (row.state === "ended")
      return { kind: "not_live", thread_id: rowKey(row), title: escapeForDisplay(row.title), device: row.device, row }
    return { kind: "control", control: createRelayControl(options.remote, row), row }
  }
  const session = targetSession(current, resolved.thread)
  if (session === undefined) {
    // A thread whose endpoint answered but was refused for its host's identity is not ended: the refusal is the answer.
    const refusal = addressBook(options, current).find((entry) => entry.thread_id === resolved.thread)?.identity_refusal
    if (refusal !== undefined) throw refusal
    return { kind: "not_live", thread_id: resolved.thread, title: resolved.entry.name }
  }
  if (session.status === "opening")
    return {
      kind: "error",
      result: unacted(
        failure(
          "host_unavailable",
          `Thread ${resolved.thread} is opening on its host and cannot accept controls yet.`,
          "Retry once the thread is open.",
          { thread: resolved.thread, reason: "session_opening" },
        ),
      ),
    }
  return {
    kind: "control",
    control: createLocalControl(options, session, resolved.thread, resolved.entry.name, () =>
      allScope === true ? entries : workspaceEntries(entries, options.callerWorkspaceRoot()),
    ),
  }
}
