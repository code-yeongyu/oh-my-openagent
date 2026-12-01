import type { TSchema } from "typebox"
import { Value } from "typebox/value"

import type { ThreadStructuredTurn } from "./contracts"

/**
 * FAP structured output, prompted form (docs/protocol/prompt-turn.mdx "Structured output"): the turn's answer is read for
 * one JSON value and that value is checked against the thread's `json_schema`. The value is the last fenced `json` block,
 * or the whole answer when it has no fenced block; an earlier block never stands in for a last one that does not parse.
 * Unlike the spec text (which says the prompted form is parsed only), omo validates the value, as the reference host
 * does: a value the schema forbids is `structured_error` naming where it breaks, never `structured_output`.
 * The check is `typebox/value`, which the host engine provides (a senpi loader alias), so `omo.js` carries no validator.
 */
const FENCE = /```json[^\n]*\n([\s\S]*?)```/g

export function checkStructured(answer: string, schema: Readonly<Record<string, unknown>>): ThreadStructuredTurn {
  const blocks = [...answer.matchAll(FENCE)].map((match) => match[1] ?? "")
  const text = blocks.at(-1) ?? answer
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    return { structured_error: `the answer has no valid JSON value: ${(error as Error).message}` }
  }
  // A caller's JSON Schema is checked as written: TypeBox 1.x types are plain JSON Schema, so no conversion is needed.
  const checked = schema as TSchema
  let first: { readonly instancePath?: string; readonly message?: string } | undefined
  try {
    if (Value.Check(checked, value)) return { structured_output: value }
    first = Value.Errors(checked, value)[0]
  } catch (error) {
    // A schema the checker refuses (an invalid pattern, a $ref it cannot resolve) checks nothing: never a pass.
    return { structured_error: `json_schema could not be checked: ${(error as Error).message}` }
  }
  const path = first?.instancePath === undefined || first.instancePath === "" ? "/" : first.instancePath
  return {
    structured_error: `the answer's JSON value does not satisfy json_schema at ${path}: ${first?.message ?? "rejected"}`,
  }
}
