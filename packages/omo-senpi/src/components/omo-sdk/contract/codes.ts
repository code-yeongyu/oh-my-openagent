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

// A source code no P1a call returns as its failure, with the checked reason: only rows P1a holds return it, no core
// produces it today (a grep of thread/, remote/ and omo-sdk/ finds no producer), it is part of an ok answer, or only a
// principal P1a-s wires can meet it.
export const HELD_CODES: Readonly<Record<string, HeldCode>> = {
  local_only: { because: "held-rows", rows: ["remote.sessions.open", "remote.sessions.send"] },
  approval_route_locked: {
    because: "no-producer",
    note: "no producer in the source today (declared in THREAD_ERROR_CODES only); answering a dialog is attach's, held for P1a-s",
  },
  approval_unavailable: {
    because: "no-producer",
    note: "no producer in the source today (declared in THREAD_ERROR_CODES only); answering a dialog is attach's, held for P1a-s",
  },
  orphaned: { because: "no-producer", note: "no producer in the source today (declared in THREAD_ERROR_CODES only)" },
  no_active_turn: {
    because: "no-producer",
    note: "no producer in the source today (declared in THREAD_ERROR_CODES only); an idle interrupt answers ok with interrupted false",
  },
  transport_closed: {
    because: "no-producer",
    note: "no producer in the source today (declared in THREAD_ERROR_CODES only); a closed socket maps to device_unavailable",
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
