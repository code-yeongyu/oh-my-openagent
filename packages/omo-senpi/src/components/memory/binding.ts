import { createHash } from "node:crypto"

export const MEMORY_BINDING_CUSTOM_TYPE = "senpi-memory.session-binding"

export interface MemorySessionBinding {
  readonly identity: string
  readonly repoPathHash: string
  readonly boundAt: number
}

export interface SessionEntryLike {
  readonly type?: unknown
  readonly customType?: unknown
  readonly data?: unknown
}

export function createMemoryBinding(input: {
  readonly identity: string
  readonly repoPath: string
  readonly boundAt: number
}): MemorySessionBinding {
  return {
    identity: input.identity,
    repoPathHash: createHash("sha256").update(input.repoPath, "utf8").digest("hex"),
    boundAt: input.boundAt,
  }
}

/**
 * The latest binding as a fold over the session's history. session-binding.ts reads it as a part of the plugin's shared
 * history fold, so the history is read once per load and later reads fold only the entries appended since (#15434).
 */
export const latestMemoryBinding = {
  initial: (): MemorySessionBinding | undefined => undefined,
  add: (latest: MemorySessionBinding | undefined, entry: SessionEntryLike): MemorySessionBinding | undefined =>
    entry.type === "custom" && entry.customType === MEMORY_BINDING_CUSTOM_TYPE && isMemorySessionBinding(entry.data)
      ? entry.data
      : latest,
}

export function isMemorySessionBinding(value: unknown): value is MemorySessionBinding {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false
  return (
    typeof Reflect.get(value, "identity") === "string" &&
    typeof Reflect.get(value, "repoPathHash") === "string" &&
    typeof Reflect.get(value, "boundAt") === "number"
  )
}
