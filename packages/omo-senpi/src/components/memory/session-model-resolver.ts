import { isPlainRecord } from "@oh-my-opencode/utils/record-type-guard"
import type { ReflectionSessionModel } from "./worker"

export function resolveMemorySessionModel(eventContext: unknown): ReflectionSessionModel | undefined {
  if (!isPlainRecord(eventContext)) return undefined
  const model = eventContext.model
  if (!isPlainRecord(model)) return undefined
  const provider = model.provider
  const id = model.id
  if (typeof provider !== "string" || provider.length === 0) return undefined
  if (typeof id !== "string" || id.length === 0) return undefined
  return { provider, id }
}
