import type { RootCallKey, OmoFailure } from "../contract"
import type { ThreadCore } from "../../thread/sdk-core"
import { threadFailure } from "./thread-failures"

export const NO_ACCOUNT: OmoFailure = {
  kind: "error",
  error: {
    code: "device_unavailable",
    message: "This device reaches no omo account, so no account listing holds the thread's row.",
    next_action: "Sign in (omo login), then retry.",
  },
}

export async function resolveAnswer(
  decided: Awaited<ReturnType<ThreadCore["resolveAccountRow"]>>,
): Promise<OmoFailure | import("../contract/results/threads").ThreadResolveResult> {
  if (decided.kind === "error") return threadFailure(decided.error)
  if (decided.kind === "no_account") return NO_ACCOUNT
  if (decided.kind === "remote_error") return (await import("./remote-failures")).remoteFailure(decided.failure)
  if (decided.kind === "not_listed")
    return {
      kind: "error",
      error: {
        code: "not_found",
        message: `${decided.thread} is not in the account's listing of its device.`,
        next_action: "Run omo thread list --all-scope.",
        details: { thread: decided.thread },
      },
    }
  return decided
}

/** Amendment 24: neither the delivery row nor the engine admission carries an attachment yet. Reject before choosing a target. */
export const ATTACHMENT_REFUSAL: OmoFailure = {
  kind: "error",
  error: {
    code: "unsupported",
    message: "A thread delivery cannot carry attachments yet.",
    next_action: "Send text without attachments.",
    details: { feature: "attachments" },
  },
}

/** These roots open a session on an existing host; its launch spec is fixed by the installation. */
export const HOST_SPEC_FIXED: OmoFailure = {
  kind: "error",
  error: {
    code: "unsupported",
    message: "An existing thread host cannot change its launch spec.",
    next_action: "Use the installation's trusted host launcher before creating the session.",
    details: { feature: "launch_spec" },
  },
}

type Input = Readonly<Record<string, unknown>>
export async function unbuilt(
  key: RootCallKey,
  input: unknown,
  acted: readonly string[],
): Promise<OmoFailure | undefined> {
  if (typeof input !== "object" || input === null) return undefined
  const { ROOT_CALLS } = await import("../contract/calls")
  const schema = Object.keys((ROOT_CALLS[key].input as { readonly properties?: object }).properties ?? {})
  const fields = Object.entries(input as Input)
    .filter(([field, value]) => value !== undefined && schema.includes(field) && !acted.includes(field))
    .map(([field]) => field)
  if (fields.length === 0) return undefined
  return {
    kind: "error",
    error: {
      code: "not_implemented",
      message: `${key} does not act on ${fields.join(", ")} in this release of the omo SDK.`,
      next_action: "Call it without those fields, or use the omo command that offers them.",
      details: { fields },
    },
  }
}
