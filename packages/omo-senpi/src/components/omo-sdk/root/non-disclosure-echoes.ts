import type { Captured } from "./non-disclosure-recording"

// The ONE named, counted exception (B8, carried by slice T1b's PR 15000): the thread core's thrown() (thread/sdk-core/
// failures.ts) answers internal_error with the unexpected exception's message in its own message, as every shipped thread
// surface does today. It is admitted only there; once B8 removes the echo the count is 0 and this test fails, so T1b's
// change deletes the entry and the scan is fully strict.
const B8_ECHO = { code: "internal_error", prefix: "Thread operation failed: " } as const

export function isB8Echo(entry: Captured): boolean {
  if (!entry.key.startsWith("threads.")) return false
  const error = (entry.answer as { readonly error?: { readonly code?: unknown; readonly message?: unknown } }).error
  return error?.code === B8_ECHO.code && typeof error.message === "string" && error.message.startsWith(B8_ECHO.prefix)
}
// Where the B8 echo is expected today: the thread calls that reach a faulting host for a principal the root serves. The
// keyed controls (create, interrupt, close, setModel, rename) are admitted through the gateway store first (#14995), so a
// faulting store answers them with fixed text before any host is reached.
export const EXPECTED_B8_ECHO: Readonly<Record<"ok" | "fault", Readonly<Record<string, readonly string[]>>>> = {
  ok: {},
  fault: {
    script: ["threads.resolve", "threads.locate", "threads.send", "threads.resume", "threads.release"],
    person: ["threads.resolve", "threads.locate", "threads.send", "threads.resume", "threads.release"],
  },
}
// Where a caller's own input comes back in the answer to that caller, as observed (reported to the design lane).
export const EXPECTED_INPUT_ECHO: Readonly<Record<"ok" | "fault", Readonly<Record<string, readonly string[]>>>> = {
  ok: {
    script: [
      "threads.resolve",
      "threads.read",
      "threads.locate",
      "threads.send",
      "threads.resume",
      "threads.interrupt",
      "threads.restart",
      "threads.retract",
      "threads.close",
      "threads.release",
      "threads.setModel",
      "threads.setReasoning",
      "threads.rename",
      "threads.archive",
      "threads.handoff",
      "threads.extensions.call",
      "devices.rename",
      "devices.resolve",
      "devices.revoke",
      "deviceService.topics.send",
    ],
    person: [
      "threads.resolve",
      "threads.read",
      "threads.locate",
      "threads.send",
      "threads.resume",
      "threads.interrupt",
      "threads.restart",
      "threads.retract",
      "threads.close",
      "threads.release",
      "threads.setModel",
      "threads.setReasoning",
      "threads.rename",
      "threads.archive",
      "threads.handoff",
      "threads.extensions.call",
      "devices.rename",
      "devices.resolve",
      "devices.revoke",
      "deviceService.topics.send",
    ],
    session: [
      "threads.resolve",
      "threads.read",
      "threads.locate",
      "threads.send",
      "threads.resume",
      "threads.interrupt",
      "threads.restart",
      "threads.retract",
      "threads.close",
      "threads.setModel",
      "threads.setReasoning",
      "threads.rename",
      "threads.archive",
      "threads.handoff",
      "devices.rename",
      "devices.resolve",
      "threads.extensions.sessionCall",
    ],
  },
  // A send names the caller's device back in the not_found refusal of the device resolver, as devices.resolve does.
  fault: { script: ["deviceService.topics.send"], person: ["deviceService.topics.send"] },
}
