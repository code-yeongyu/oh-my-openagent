import type { ROOT_CALLS } from "./calls"
import type { RootCallKey } from "./root"

// Whether the core that answers each call that can wait honours signal and deadline_ms today (design lane ruling on
// review 6061342489 H4). `honoured`: the core takes both today, the remote module's members (R/types.ts Opts:
// signal and deadlineMs). `gap`: the type promises the options and the core ignores them; the row stays in
// unresolved.json until the slice that wires them adds a cancellation scenario and a deadline scenario.
type WaitingCallKey = {
  [Key in RootCallKey]: (typeof ROOT_CALLS)[Key]["waits"] extends true ? Key : never
}[RootCallKey]

/**
 * Read calls whose core takes neither option, honoured by the root racing the answer (design lane ruling (A) on account.devices):
 * root/call-conventions.test.ts generates its cancel, deadline and dispose cases over this list.
 */
export const ROOT_RACED_CALLS = [
  "account.devices",
  "threads.messages",
  "threads.harnesses",
  "threads.devices",
  "threads.extensions.sessionOps",
  "threads.read",
  "threads.models",
] as const

const HONOURED = new Set<string>([
  ...ROOT_RACED_CALLS,
  "threads.resolve",
  "threads.entries",
  "threads.get",
  "threads.wait",
  "threads.follow",
  "threads.sendAndFollow",
  "threads.resume",
  "threads.retract",
  // The thread core's controls (sdk-core/controls.ts over control/keyed-run.ts), #14951.
  "threads.interrupt",
  "threads.close",
  "threads.unload",
  "threads.setModel",
  "threads.setReasoning",
  "threads.rename",
  "threads.archive",
  "threads.release",
  "threads.adopt",
  "threads.handoff",
  "threads.attach",
  "threads.aliases.resolve",
  "threads.aliases.set",
  "threads.aliases.clear",
  // A stop before the op is sent answers cancelled or timeout; one during its declared await ends the wait with the store's
  // own await_unresolved (the op committed), T1e #14953.
  "threads.extensions.sessionCall",
  "devices.enroll",
  "devices.rename",
  "devices.resolve",
  // Up to the DELETE: a revoke already sent is waited for (omo-sdk/devices/revoke.ts).
  "devices.revoke",
  "deviceService.status",
  "deviceService.info",
  "deviceService.enable",
  "deviceService.disable",
  "deviceService.control",
  "deviceService.setControl",
  "deviceService.wake",
  "deviceService.setWake",
  "deviceService.bootstrap",
  "sync.status",
  "sync.disable",
  "sync.approve",
  "sync.confirmApproval",
  "sync.ownership.list",
  "sync.ownership.setAside",
  "sync.ownership.use",
  "sync.recover",
  "sync.enable",
  "sync.retirePin",
])

export type Cancellation = "honoured" | "gap"

export const cancellationOf = (key: WaitingCallKey): Cancellation => (HONOURED.has(key) ? "honoured" : "gap")

export const HONOURED_CALLS: readonly WaitingCallKey[] = [...HONOURED] as WaitingCallKey[]
