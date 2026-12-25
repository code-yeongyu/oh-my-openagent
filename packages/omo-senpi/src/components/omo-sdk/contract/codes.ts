import { ACCOUNT_DEVICE_CODES } from "./code-account-device"
import { BOUNDARY_CODES } from "./code-boundary"
import { THREAD_CODES } from "./code-thread"
import { ENROLLMENT_CODES } from "./code-enrollment"

// The code registry of design 4.4: every failure code a P1a row returns in its refusal scenarios
// and the form of its next_action (the SDK operation to call next, never a CLI verb). A code of the three
// source lists that no P1a row returns is in HELD_CODES with the reason; the check fails on a code in neither.
export const OMO_CODE_REGISTRY = {
  ...ACCOUNT_DEVICE_CODES,
  ...BOUNDARY_CODES,
  ...THREAD_CODES,
  ...ENROLLMENT_CODES,
} as const

/**
 * Design 4.4: reserved for a call whose slice has not landed. It is outside the registry on purpose: no row may return
 * it as an outcome (a scenario that expects it fails, script/sdk-parity/conformance.ts), so no refusal scenario names it.
 */
const RESERVED_CODES = ["not_implemented"] as const

export type OmoCode = keyof typeof OMO_CODE_REGISTRY | (typeof RESERVED_CODES)[number]

export type HeldCode =
  | { readonly because: "held-rows"; readonly rows: readonly string[] }
  | { readonly because: "no-producer"; readonly note: string }
  | { readonly because: "inside-ok-answer"; readonly row: string; readonly note: string }
  | { readonly because: "principal-only"; readonly note: string }

// A code can be absent from P1a even when another surface produces it. The thread wire-only reasons
// distinguish those cases from session-specific refusals and errors carried inside a successful answer.
export const HELD_CODES: Readonly<Record<string, HeldCode>> = {
  local_only: { because: "held-rows", rows: ["remote.sessions.open", "remote.sessions.send"] },
  approval_route_locked: {
    because: "no-producer",
    note: "The attach surface owns dialog responses. Thread controls do not lock approval routes.",
  },
  approval_unavailable: {
    because: "no-producer",
    note: "The attach surface owns dialog responses. Thread controls do not answer approvals.",
  },
  orphaned: {
    because: "no-producer",
    note: "A thread without a live holder is inactive. A control that needs a holder reports not_resumable.",
  },
  no_active_turn: {
    because: "no-producer",
    note: "Interrupting an idle thread succeeds with interrupted false.",
  },
  transport_closed: {
    because: "no-producer",
    note: "The device SDK reports transport_closed. A thread reports device_unavailable before dispatch or an uncertain outcome after dispatch.",
  },
  prompt_not_started: {
    because: "inside-ok-answer",
    row: "threads.create",
    note: "carried inside an ok answer: the thread is created and the first prompt's failure is its prompt.error; a send to another device's session whose engine has no model credential there also fails with it (#15887), which no one-device parity scenario reaches",
  },
  reply_target_mismatch: {
    because: "principal-only",
    note: "the reply policy refuses a session answering a delivery (T1a); a script holds no reply allowance",
  },
}
