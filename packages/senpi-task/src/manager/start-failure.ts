import { userHomeDir } from "@oh-my-opencode/utils/home-directory"

import { RunnerError } from "../runners/in-process/runner-error"
import { ParentSessionRetiredError } from "../runners/parent-link"
import { RpcRequestTimeout } from "../runners/rpc/errors"
import { HostUnavailableError } from "../runners/rpc-host/daemon-contract"
import {
  HOST_START_FAILURE_REASONS,
  SESSION_START_FAILURE_REASONS,
  isTaskStartFailureReason,
  type TaskStartFailureKind,
  type TaskStartFailureReason,
} from "../state/start-failure"
import { classifyStartCause, describeStartCause, type StartCause } from "./start-failure-cause"

const GENERIC_START_FAILURE_MESSAGE = "Task runner failed to start."
const MODEL_UNAVAILABLE_MESSAGE = "The task child cannot serve this model."

const REASON_MESSAGES: Readonly<Partial<Record<TaskStartFailureReason, string>>> = {
  model_not_in_child_profile:
    "The task child cannot serve this model: its provider is not present in the child profile.",
  catalog_probe_timed_out: "The task child could not confirm this model in time: its model catalog probe timed out.",
  catalog_probe_failed: "The task child cannot serve this model: its model catalog probe failed.",
  model_context_too_small: "The task child cannot serve this model: its context window is below the start minimum.",
  host_unreachable: "The task host is unreachable (host_unreachable).",
  ensure_failed: "The task host could not be ensured (ensure_failed).",
  ensure_timed_out: "The task host did not become ready before the ensure deadline (ensure_timed_out).",
  shard_socket_too_long: "The shard socket path exceeds the platform limit (shard_socket_too_long).",
  shard_alt_root_unsafe: "The alternate shard root is unsafe (shard_alt_root_unsafe).",
  store_index_unavailable:
    "The task store index could not be recorded, so no host was opened (store_index_unavailable).",
  host_incompatible:
    "The recorded task host is incompatible; the child was not opened anywhere else (host_incompatible).",
  host_persona_unsupported:
    "The child's record names a task host that cannot hold its instructions and tool policy, so it is not reopened anywhere until that host is upgraded to one that advertises session_persona (host_persona_unsupported).",
  open_timed_out: "The task host did not finish opening the child session in time (open_timed_out).",
  launch_spec_insecure:
    "The task host launch spec is writable by other users or not owned by you, so no task host was started (launch_spec_insecure).",
}

const SESSION_REFUSAL_REASONS = new Set<TaskStartFailureReason>(SESSION_START_FAILURE_REASONS)
const HOST_UNAVAILABLE_REASONS = new Set<TaskStartFailureReason>(HOST_START_FAILURE_REASONS)

export type StartFailureDescription = {
  readonly errorMessage: string
  readonly failureKind?: TaskStartFailureKind
  readonly failureReason?: TaskStartFailureReason
  readonly eventFacts?: Readonly<Record<string, unknown>>
}

export function describeStartFailure(error: unknown): StartFailureDescription {
  const retired = ParentSessionRetiredError.from(error)
  if (retired !== undefined) {
    return {
      errorMessage: retired.message,
      failureKind: "session_unavailable",
      eventFacts: { failure_kind: "session_unavailable" },
    }
  }
  if (!RunnerError.is(error)) return { errorMessage: GENERIC_START_FAILURE_MESSAGE }
  const failureKind = error.failure.kind
  const reason = isTaskStartFailureReason(error.failure.reason) ? error.failure.reason : undefined
  const { rejected_while: rejectedWhile, exit, launch_spec_path: specPath } = error.failure
  const budget = reason === "model_context_too_small" ? error.failure.model_budget : undefined
  const namedSpec = reason === "launch_spec_insecure" && specPath !== undefined ? homeRelative(specPath) : undefined
  // A reason that is present but outside the closed enum marks the failure as untrusted: nothing
  // beyond the stable classification is derived from it, including its cause.
  const trusted = error.failure.reason === undefined
  const cause = trusted ? causeOf(failureKind, error.failure.cause) : undefined
  const exited = trusted && cause === undefined && rejectedWhile === "exited" ? exit : undefined
  const errorMessage =
    trusted && error.failure.cause instanceof RpcRequestTimeout
      ? `Child prompt failed to start: the child did not answer ${error.failure.cause.command} within ${error.failure.cause.deadlineMs} ms. Action: inspect task_output; run it again with task.`
      : namedSpec !== undefined
        ? launchSpecInsecureMessage(namedSpec)
        : budget !== undefined
          ? `The task child cannot serve this model: its context window of ${budget.context_window} tokens is ${budget.shortfall} tokens short of the ${budget.start_minimum}-token start minimum.`
          : cause !== undefined
            ? causedMessage(failureKind, cause)
            : exited !== undefined && failureKind === "child-prompt-failed"
              ? `Child prompt failed to start: ${describeChildExit(exited)}.`
              : publicMessage(failureKind, reason)
  // A host that refuses a designated child for a missing capability names the chain only in the
  // engine error; the public message above is a fixed string, so the chain never reaches the
  // record (#12778). Append it when the refusal carries one: the chain is omo-computed model
  // names, never child output, and the reason must be a valid closed-enum member, so an
  // off-enum reason still leaks nothing.
  const designation = designatedModelsSuffix(failureKind, reason, error)
  const message =
    designation === "" || errorMessage.includes(designation.trim())
      ? errorMessage
      : `${errorMessage}${designation}`
  return {
    errorMessage: message,
    failureKind,
    ...(reason === undefined ? {} : { failureReason: reason }),
    eventFacts: {
      failure_kind: failureKind,
      ...(reason === undefined ? {} : { failure_reason: reason }),
      ...(namedSpec === undefined ? {} : { launch_spec_path: namedSpec }),
      ...(budget ?? {}),
      ...(rejectedWhile === undefined ? {} : { rejected_while: rejectedWhile }),
      ...(exit === undefined ? {} : { exit_kind: exit.kind, exit_code: exit.code, exit_signal: exit.signal }),
      ...(cause ?? {}),
    },
  }
}

function causeOf(kind: TaskStartFailureKind, cause: unknown): StartCause | undefined {
  return kind === "child-prompt-failed" || kind === "session_unavailable" ? classifyStartCause(cause) : undefined
}

function designatedModelsSuffix(
  kind: TaskStartFailureKind,
  reason: TaskStartFailureReason | undefined,
  error: RunnerError,
): string {
  if (kind !== "host_unavailable" && kind !== "session_unavailable") return ""
  if (reason === undefined) return ""
  const cause = error.failure.cause
  if (!(cause instanceof HostUnavailableError)) return ""
  const chain = cause.designatedChain
  if (chain === undefined || chain === "") return ""
  return ` Designated models: ${chain}.`
}

function causedMessage(kind: TaskStartFailureKind, cause: StartCause): string {
  return kind === "child-prompt-failed"
    ? `Child prompt failed to start: ${describeStartCause(cause, "prompt")}.`
    : `The child session could not be opened: ${describeStartCause(cause, "session")}.`
}

function describeChildExit(exit: NonNullable<RunnerError["failure"]["exit"]>): string {
  const how = exit.signal !== null ? `signal ${exit.signal}` : exit.code !== null ? `code ${exit.code}` : "no exit code"
  return `the child process exited before accepting it (${exit.kind}, ${how})`
}

function homeRelative(path: string): string {
  const home = userHomeDir()
  return home !== "" && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

function launchSpecInsecureMessage(path: string): string {
  return `The task host launch spec is writable by other users or not owned by you, so no task host was started (launch_spec_insecure: ${path}). Fix: run chmod 644 ${path} and make sure the file is yours.`
}

function publicMessage(kind: TaskStartFailureKind, reason: TaskStartFailureReason | undefined): string {
  const reasonMessage = reason === undefined ? undefined : REASON_MESSAGES[reason]
  if (reasonMessage !== undefined) return reasonMessage

  switch (kind) {
    case "depth-exceeded":
      return "In-process child depth limit exceeded."
    case "session-create-failed":
      return "In-process child session creation failed."
    case "child-prompt-failed":
      return "Child prompt failed to start."
    case "tools_unavailable":
      return "Parent kernel tools are unavailable for this child."
    case "model_unavailable":
      return MODEL_UNAVAILABLE_MESSAGE
    case "usage_limit":
      return "Every available model is behind a remembered usage limit. Retry once it resets or select another provider."
    case "session_unavailable":
      return reason !== undefined && SESSION_REFUSAL_REASONS.has(reason)
        ? `The task host refused the child session (${reason}).`
        : "The task host could not open the child session."
    case "host_unavailable":
      return reason !== undefined && HOST_UNAVAILABLE_REASONS.has(reason)
        ? `The task host is unavailable (${reason}).`
        : "The task host is unavailable."
    case "child-turn-failed":
      return GENERIC_START_FAILURE_MESSAGE
    case "session-teardown-failed":
      return "The child session was refused, and shutting it down failed; inspect the engine before respawning."
    case "child-unresponsive":
      return "The child stopped answering. Action: inspect task_output; run it again with task."
    case "suspended_unresumable":
      return "The child could not be resumed."
    case "model_chain_exhausted":
      return "Every designated model for this task was refused, and a child never runs on any other model."
    case "async_work_pending":
      return "The child ended its turn while its own async work was still pending."
    default:
      return assertNever(kind)
  }
}

function assertNever(value: never): never {
  throw new Error(`Unexpected task start failure kind: ${JSON.stringify(value)}`)
}
