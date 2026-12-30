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
export const ROOT_RACED_CALLS = ["account.devices", "threads.harnesses", "threads.devices"] as const

const HONOURED = new Set<string>([
  "deviceService.endpoints",
  "deviceService.unregisterEndpoint",
  ...ROOT_RACED_CALLS,
  "threads.resolve",
  "threads.list",
  "threads.read",
  "threads.interrupt",
  "threads.close",
  "threads.rename",
  "threads.setModel",
  "threads.setReasoning",
  "threads.archive",
  "threads.handoff",
  "threads.entries",
  "threads.messages",
  "threads.locate",
  "threads.unload",
  "threads.get",
  "threads.wait",
  "threads.resume",
  "threads.extensions.sessionOps",
  "threads.extensions.sessionCall",
  "threads.retract",
  "threads.restart",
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
  "deviceService.topics.send",
  "deviceService.topics.subscribe",
  "daemon.stopAll",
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
  "install.setup.detect",
  "install.setup.plan",
  "install.setup.apply",
  "install.update",
])

export type Cancellation = "honoured" | "gap"

export const cancellationOf = (key: WaitingCallKey): Cancellation => (HONOURED.has(key) ? "honoured" : "gap")

export const HONOURED_CALLS: readonly WaitingCallKey[] = [...HONOURED] as WaitingCallKey[]
