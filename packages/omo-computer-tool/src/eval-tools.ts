import { type Accept, type ComputerEngine, createComputerSdk, invalidArguments } from "@oh-my-opencode/omo-computer-sdk"

import { type Fields, isRecord, parseActions, parseCall } from "./arguments.ts"

const MiB = 1024 * 1024

function bytes(data: unknown): number {
  const json = JSON.stringify(data)
  if (json === undefined) invalidArguments("Expected JSON data")
  return Buffer.byteLength(json)
}

function checkInput(input: unknown) {
  if (bytes(input) > MiB) {
    throw Object.assign(new RangeError("Arguments exceed 1 MiB"), { code: "COMPUTER_ARGUMENTS_TOO_LARGE" })
  }
}

function checkResult(result: unknown, limit: number) {
  if (bytes(result) > limit) {
    throw Object.assign(new RangeError(`Result exceeds ${limit} bytes`), { code: "COMPUTER_RESULT_TOO_LARGE" })
  }
}

type ToolOptions = Parameters<typeof createComputerSdk>[1] & {
  /** The most bytes the host can carry back. A larger value is left out; the receipt of the input is not. */
  readonly maxResultBytes?: number
}

/**
 * A failed call as an answer. An error loses everything but its message and code on the way into a kernel, and the
 * caller needs the receipt of what was already sent. Only typed failures become one; a defect still throws.
 */
export function failedReceipt(error: unknown) {
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") throw error
  const fields: Fields = { ...error }
  const field = (name: string) => fields[name] ?? null
  return {
    value: null,
    toolCallId: field("toolCallId"),
    stop: field("stop"),
    step: field("step"),
    report: field("report"),
    reports: fields.reports ?? [],
    auditIds: fields.auditIds ?? [],
    observation: field("observation"),
    ...(fields.unreleased === undefined ? {} : { unreleased: fields.unreleased }),
    failure: {
      code: error.code,
      message: error.message,
      reason: field("reason"),
      disposition: field("disposition"),
      candidates: field("candidates"),
    },
  }
}

/** Host bindings for the existing eval kernel. The host supplies IDs and the signal, never the caller. */
export function createComputerTools(
  engine: ComputerEngine,
  { maxResultBytes = 8 * MiB, ...options }: ToolOptions = {},
) {
  const sdk = createComputerSdk(engine, options)
  const carried =
    (accept: Accept | undefined): Accept =>
    (result) => {
      checkResult(result, maxResultBytes)
      return accept?.(result)
    }
  const tools = {
    async computer(toolCallId: string, input: unknown, signal?: AbortSignal, accept?: Accept) {
      checkInput(input)
      return sdk.chain(toolCallId, parseCall(input), signal, carried(accept))
    },
    async computer_actions(toolCallId: string, input: unknown, signal?: AbortSignal, accept?: Accept) {
      checkInput(input)
      return sdk.batch(toolCallId, parseActions(input), signal, carried(accept))
    },
  }
  return {
    ...tools,
    /** The one entry of the eval binding: what the preludes send, answered with a receipt either way. */
    dispatch: (toolCallId: string, input: unknown, signal?: AbortSignal, accept?: Accept) =>
      (isRecord(input) && input.action === "batch" ? tools.computer_actions : tools.computer)(
        toolCallId,
        input,
        signal,
        accept,
      ).catch(failedReceipt),
    contextCompacted: sdk.contextCompacted,
    dropApps: sdk.dropApps,
  }
}
