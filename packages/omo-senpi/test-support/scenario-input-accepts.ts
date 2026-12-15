import { Type } from "typebox"
import { Check } from "typebox/value"

import { inputAccepts, ROOT_CALLS } from "../src/components/omo-sdk/contract"
import type { RootCallKey } from "../src/components/omo-sdk/contract/root"

const isCall = (key: string): key is RootCallKey => Object.hasOwn(ROOT_CALLS, key)

/**
 * Whether a scenario's input is inside the call's input schema. `exempt` names fields whose values the run supplies
 * (an earlier call's answer): their own values are not checked, but every other field still is, and the input may not
 * omit a field the schema requires. Kept with the parity harness so the shipped root carries only the plain check.
 */
export function scenarioInputAccepts(key: string, input: unknown, exempt: readonly string[] = []): boolean {
  if (exempt.length === 0 || !isCall(key)) return inputAccepts(key, input)
  const present = typeof input === "object" && input !== null && exempt.every((field) => Object.hasOwn(input, field))
  if (!present) return false
  const rest = Object.fromEntries(Object.entries(input).filter(([field]) => !exempt.includes(field)))
  return Check(Type.Omit(ROOT_CALLS[key].input, [...exempt]), rest)
}
