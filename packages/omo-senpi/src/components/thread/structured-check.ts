import Schema from "typebox/schema"

/**
 * FAP structured output, prompted form (docs/protocol/prompt-turn.mdx "Structured output"): the turn's answer is read for
 * one JSON value and that value is checked against the thread's `json_schema`. The value is the last fenced `json` block,
 * or the whole answer when it has no fenced block; an earlier block never stands in for a last one that does not parse.
 * Unlike the spec text (which says the prompted form is parsed only), omo validates the value, as the reference host
 * does: a value the schema forbids is `structured_error` naming where it breaks, never `structured_output`.
 *
 * Loaded through the thread client sidecar (`live-surface.ts`), so the schema compiler stays out of the entry bundle.
 */
export type StructuredTurn = { readonly structured_output: unknown } | { readonly structured_error: string }

const FENCE = /```json[^\n]*\n([\s\S]*?)```/g

export function checkStructured(answer: string, schema: Readonly<Record<string, unknown>>): StructuredTurn {
  const blocks = [...answer.matchAll(FENCE)].map((match) => match[1] ?? "")
  const text = blocks.at(-1) ?? answer
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    return { structured_error: `the answer has no valid JSON value: ${(error as Error).message}` }
  }
  let errors: readonly { readonly instancePath?: string; readonly message?: string }[]
  try {
    const [valid, found] = Schema.Compile(schema).Errors(value)
    if (valid) return { structured_output: value }
    errors = found
  } catch (error) {
    // A schema the compiler refuses (an invalid pattern, a $ref it cannot resolve) checks nothing: never a pass.
    return { structured_error: `json_schema could not be checked: ${(error as Error).message}` }
  }
  const first = errors[0]
  const path = first?.instancePath === undefined || first.instancePath === "" ? "/" : first.instancePath
  return {
    structured_error: `the answer's JSON value does not satisfy json_schema at ${path}: ${first?.message ?? "rejected"}`,
  }
}
