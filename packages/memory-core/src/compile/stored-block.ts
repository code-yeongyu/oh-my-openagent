import type { CompiledMemoryBlock } from "./cache"

/** A persisted block with the expiry slot it was compiled in and every instant its revision declares. */
export interface StoredBlock extends CompiledMemoryBlock {
  readonly slot: string
}

export function encodeStoredBlock({ block, slot, expiries, optionalRefs }: StoredBlock): string {
  return JSON.stringify({ block, slot, expiries: expiries.map(({ path, expiresAtMs }) => [path, expiresAtMs]), optionalRefs })
}

/** A stored block, or `undefined` when the entry is not readable as one (it is then recompiled and rewritten). */
export function decodeStoredBlock(text: string): StoredBlock | undefined {
  try {
    const { block, slot, expiries, optionalRefs }: Record<string, unknown> = JSON.parse(text)
    if (typeof block !== "string" || typeof slot !== "string" || !Array.isArray(expiries)) return undefined
    const pairs: unknown[] = expiries
    const parsed = pairs.flatMap((pair) => {
      const [path, expiresAtMs]: unknown[] = Array.isArray(pair) ? pair : []
      return typeof path === "string" && typeof expiresAtMs === "number" && Number.isFinite(expiresAtMs)
        ? [{ path, expiresAtMs }]
        : []
    })
    if (optionalRefs !== undefined && !(Array.isArray(optionalRefs) && optionalRefs.every(ref => typeof ref === "string" && /^[a-f0-9]{64}$/.test(ref)))) return undefined
    return parsed.length === pairs.length ? { block, slot, expiries: parsed, ...(optionalRefs && { optionalRefs }) } : undefined
  } catch {
    return undefined
  }
}
