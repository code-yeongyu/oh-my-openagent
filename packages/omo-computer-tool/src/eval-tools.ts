import { classifyCallChain, METHODS } from "@oh-my-opencode/omo-computer-protocol"
import {
  type Accept,
  type ComputerEngine,
  type ComputerStep,
  createComputerSdk,
  invalidArguments,
} from "@oh-my-opencode/omo-computer-sdk"

import { type Fields, isRecord, only, parseActions, parseCall } from "./arguments.ts"
import { naming, Pictures } from "./pictures.ts"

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
      delivered: field("delivered"),
      candidates: field("candidates"),
    },
  }
}

function stepsOf(input: unknown) {
  return isRecord(input) && input.action === "batch" ? parseActions(input) : parseCall(input)
}

const isPicture = (input: unknown): input is Fields => isRecord(input) && input.action === "picture"

/**
 * Whether the cell asks what computer use lacks on this computer. The host answers that itself: it looks at no screen,
 * needs no permission of the user, and the engine may be what is missing.
 */
export function isDiagnosis(input: unknown): boolean {
  if (!isRecord(input) || input.action !== "diagnose") return false
  only(input, "action")
  return true
}

/** Input to the whole desktop or to a display goes where the user's own pointer and keys go. */
function takesTheScreen({ method, params }: ComputerStep): boolean {
  if (!("target" in params) || typeof params.target !== "string") return false
  if (METHODS.find(({ name }) => name === method)?.effect !== "exec") return false
  return params.target.toLowerCase() === "desktop" || params.target.startsWith("display:")
}

/**
 * What a call of the eval binding needs from the user, for the host that has to ask for it. A malformed call throws
 * what its dispatch would answer with.
 */
export function callNeeds(input: unknown): { readonly tier: "read" | "exec"; readonly foreground: boolean } {
  if (isPicture(input)) return { tier: "read", foreground: false }
  checkInput(input)
  const steps = stepsOf(input)
  const verdict = classifyCallChain(steps)
  if (verdict.kind === "refused") invalidArguments(verdict.reason)
  return { tier: verdict.tier, foreground: steps.some(takesTheScreen) }
}

/** Host bindings for the existing eval kernel. The host supplies IDs and the signal, never the caller. */
export function createComputerTools(
  engine: ComputerEngine,
  { maxResultBytes = 8 * MiB, ...options }: ToolOptions = {},
) {
  const sdk = createComputerSdk(engine, options)
  const pictures = new Pictures()
  // The kernel gets the name of a picture, so only that counts for the size.
  const carried =
    (accept: Accept | undefined): Accept =>
    (result) => {
      checkResult(naming(result), maxResultBytes)
      return accept?.(result)
    }
  const tools = {
    async computer(toolCallId: string, input: unknown, signal?: AbortSignal, accept?: Accept) {
      checkInput(input)
      return pictures.keep(await sdk.chain(toolCallId, parseCall(input), signal, carried(accept)))
    },
    async computer_actions(toolCallId: string, input: unknown, signal?: AbortSignal, accept?: Accept) {
      checkInput(input)
      return pictures.keep(await sdk.batch(toolCallId, parseActions(input), signal, carried(accept)))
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
    dispatch(toolCallId: string, input: unknown, signal?: AbortSignal, accept?: Accept) {
      if (isPicture(input)) return tools.computer_picture(input).catch(failedReceipt)
      const call = isRecord(input) && input.action === "batch" ? tools.computer_actions : tools.computer
      return call(toolCallId, input, signal, accept).catch(failedReceipt)
    },
    contextCompacted: sdk.contextCompacted,
    dropApps() {
      sdk.dropApps()
      pictures.clear()
    },
  }
}
