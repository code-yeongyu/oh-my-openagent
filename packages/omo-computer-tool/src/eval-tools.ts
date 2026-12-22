import { type ComputerEngine, createComputerSdk, invalidArguments } from "@oh-my-opencode/omo-computer-sdk"

import { type Fields, isRecord, only, parseActions, parseCall } from "./arguments.ts"
import { Pictures } from "./pictures.ts"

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

function checkResult<T extends { readonly value: unknown }>(result: T, limit: number): T {
  if (bytes(result) > limit) {
    const { value: _value, ...evidence } = result
    throw Object.assign(new RangeError(`Result exceeds ${limit} bytes`), {
      code: "COMPUTER_RESULT_TOO_LARGE",
      ...evidence,
    })
  }
  return result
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
      delivered: field("delivered"),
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
  const pictures = new Pictures()
  const tools = {
    async computer(toolCallId: string, input: unknown, signal?: AbortSignal) {
      checkInput(input)
      return checkResult(pictures.keep(await sdk.chain(toolCallId, parseCall(input), signal)), maxResultBytes)
    },
    async computer_actions(toolCallId: string, input: unknown, signal?: AbortSignal) {
      checkInput(input)
      const steps = parseActions(input)
      return checkResult(pictures.keep(await sdk.batch(toolCallId, steps, signal)), maxResultBytes)
    },
    /** The pixels behind the `picture` of an earlier receipt, once. */
    async computer_picture(input: Fields) {
      only(input, "action", "frameId")
      return pictures.take(input.frameId)
    },
  }
  return {
    ...tools,
    /** The one entry of the eval binding: what the preludes send, answered with a receipt either way. */
    dispatch(toolCallId: string, input: unknown, signal?: AbortSignal) {
      if (isRecord(input) && input.action === "picture") return tools.computer_picture(input).catch(failedReceipt)
      const call = isRecord(input) && input.action === "batch" ? tools.computer_actions : tools.computer
      return call(toolCallId, input, signal).catch(failedReceipt)
    },
    contextCompacted: sdk.contextCompacted,
    dropApps() {
      sdk.dropApps()
      pictures.clear()
    },
  }
}
