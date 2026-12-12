import {
  ComputerRefusal,
  ComputerStepError,
  type HelperResult,
  type SequenceFailure,
} from "@oh-my-opencode/omo-computer-sdk"

type Part =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }

/** What a `tool.computer` call hands back to the host: content parts, structured details and the error flag. */
export interface ComputerToolResult {
  readonly content: readonly Part[]
  readonly details: Readonly<Record<string, unknown>>
  readonly isError?: true
}

function imageOf(value: unknown): Part | undefined {
  if (typeof value !== "object" || value === null) return undefined
  const data = Reflect.get(value, "data")
  const mimeType = Reflect.get(value, "mimeType")
  return typeof data === "string" && typeof mimeType === "string" && mimeType.startsWith("image/")
    ? { type: "image", data, mimeType }
    : undefined
}

export function helperSuccess(result: HelperResult): ComputerToolResult {
  const image = imageOf(result.value)
  const summary = result.report === null ? `${result.method} done.` : `${result.method}: ${result.report.effect}.`
  return {
    content: image === undefined ? [{ type: "text", text: summary }] : [image, { type: "text", text: summary }],
    details: { value: result.value, report: result.report, auditIds: result.auditIds },
  }
}

export function failureOf(
  code: string,
  message: string,
  data: Readonly<Record<string, unknown>> | null,
): ComputerToolResult {
  return {
    content: [{ type: "text", text: `${code}: ${message}` }],
    details: { code, message, data, report: null },
    isError: true,
  }
}

/** Maps a thrown SDK error to a tool failure; anything else is a bug and propagates. */
export function failureFromError(error: unknown): ComputerToolResult {
  if (error instanceof ComputerStepError) return failureOf(error.code, error.message, error.data)
  if (error instanceof ComputerRefusal) return failureOf(error.reason, error.message, null)
  throw error
}

export function sequenceFailure(failure: SequenceFailure): ComputerToolResult {
  return failureOf(
    failure.code,
    `action ${failure.index + 1} (${failure.method}) failed: ${failure.message}`,
    failure.data,
  )
}
