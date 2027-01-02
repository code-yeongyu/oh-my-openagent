import { createContext, runInContext } from "node:vm"

/**
 * Codemode: tool loops run as code. `runCodemodeBatch` collapses a
 * wave of parallel calls into one bounded-parallel batch and filters
 * payloads host-side with keep-selectors, so raw tool output never
 * floods the Captain's history. `executeCodemode` runs one sandboxed
 * program against a tools shim (status/drive/issues/limits) and
 * returns only the program's filtered result.
 */
export type CodemodeCall = {
  readonly name: string
  readonly args: Readonly<Record<string, unknown>>
  /** JSON-path style selectors (dot paths) to keep from the result. */
  readonly keep?: readonly string[]
}

export type CodemodeBatchResult = {
  readonly results: readonly unknown[]
  readonly callCount: number
  readonly totalBytesIn: number
  readonly keptBytesOut: number
}

function pickPath(value: unknown, path: string): unknown {
  let current: unknown = value
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object") return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

export function applyKeepSelectors(value: unknown, keep?: readonly string[]): unknown {
  if (!keep || keep.length === 0) return value
  const picked: Record<string, unknown> = {}
  for (const path of keep) picked[path] = pickPath(value, path)
  return picked
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8")
}

export async function runCodemodeBatch(args: {
  readonly calls: readonly CodemodeCall[]
  readonly dispatch: (call: CodemodeCall) => Promise<unknown>
  readonly maxParallel: number
}): Promise<CodemodeBatchResult> {
  const limit = Math.max(1, args.maxParallel)
  const results: unknown[] = new Array(args.calls.length)
  let totalBytesIn = 0
  let keptBytesOut = 0
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next
      next += 1
      if (index >= args.calls.length) return
      const call = args.calls[index]!
      const raw = await args.dispatch(call)
      totalBytesIn += byteLength(raw)
      const kept = applyKeepSelectors(raw, call.keep)
      keptBytesOut += byteLength(kept)
      results[index] = kept
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, args.calls.length) }, () => worker()))
  return { results, callCount: args.calls.length, totalBytesIn, keptBytesOut }
}

/**
 * Sandboxed execute: the program sees only `tools` (plus JSON/Math/
 * Promise). No require, process, or filesystem handles are exposed.
 * The threat model matches the agent itself, which already holds
 * bash; codemode exists to compress turns, not to confine the agent.
 */
export async function executeCodemode(args: {
  readonly code: string
  readonly tools: Readonly<Record<string, unknown>>
  readonly timeoutMs?: number
}): Promise<unknown> {
  const sandbox: Record<string, unknown> = {
    tools: args.tools,
    JSON,
    Math,
    Promise,
    console: { log: () => undefined, error: () => undefined, warn: () => undefined },
  }
  const context = createContext(sandbox)
  const wrapped = `(async () => { ${args.code} })()`
  const result = runInContext(wrapped, context, { timeout: args.timeoutMs ?? 10000 })
  return await (result as Promise<unknown>)
}
