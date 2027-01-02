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
 * The latest binding as an engine history fold: the session's history is read once per load and later reads fold only
 * the entries appended since (#15434). Module-level, because the engine memoizes a fold per reducer object.
 */
export const latestMemoryBinding = {
  withoutImages: true,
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

export function isMemoryOffEntry(entry: SessionEntryLike): boolean {
  return (
    entry.type === "custom" &&
    entry.customType === MEMORY_BINDING_CUSTOM_TYPE &&
    entry.data !== null &&
    typeof entry.data === "object" &&
    Reflect.get(entry.data, "enabled") === false
  )
}

// An off marker ends capture but does not release the session's recorded identity.
export const activeMemoryBinding = {
  ...latestMemoryBinding,
  add: (latest: MemorySessionBinding | undefined, entry: SessionEntryLike) =>
    isMemoryOffEntry(entry) ? undefined : latestMemoryBinding.add(latest, entry),
}
