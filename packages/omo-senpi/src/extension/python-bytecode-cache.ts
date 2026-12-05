import { lstat, readdir, rm, rmdir } from "node:fs/promises"
import { join } from "node:path"

import { defaultCommentCheckerCacheDir } from "../components/comment-checker/resolver"

/** A bytecode file nobody read or rewrote for this long belongs to a checkout or interpreter that is gone. */
export const PYTHON_BYTECODE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1_000
/** One prune visits at most this many entries, so a huge cache costs a bounded slice of one startup. */
export const PYTHON_BYTECODE_PRUNE_MAX_ENTRIES = 20_000

/**
 * Shell children inherit process.env: a bundled skill's Python must not write __pycache__ into a signed app (#11373),
 * so bytecode goes to <user cache>/omo-senpi/pycache unless the user set either variable, even to an empty string.
 * Returns the directory only when this call chose it: a prefix the user picked is never omo's to prune.
 */
export function applyPythonBytecodeCacheDefault(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  if (env.PYTHONDONTWRITEBYTECODE !== undefined || env.PYTHONPYCACHEPREFIX !== undefined) return undefined
  const prefix = join(defaultCommentCheckerCacheDir(platform, env, "omo-senpi"), "..", "pycache")
  env.PYTHONPYCACHEPREFIX = prefix
  return prefix
}

export type PruneOptions = {
  readonly now?: number
  readonly maxAgeMs?: number
  readonly maxEntries?: number
}

export type PruneResult = { readonly visited: number; readonly removed: number }

function ignoring(...codes: readonly string[]): (error: unknown) => undefined {
  return (error) => {
    if (error instanceof Error && "code" in error && typeof error.code === "string" && codes.includes(error.code))
      return undefined
    throw error
  }
}

/**
 * Removes bytecode under `root` that nothing read or wrote within `maxAgeMs` (#11389), then the directories that leaves
 * empty; `root` itself stays. CPython ignores existing __pycache__ folders once a prefix is set, so every interpreter
 * compiles the stdlib into the prefix and nothing else ever removes it. Links are never followed, and another engine
 * pruning the same tree at once only makes an entry vanish early.
 */
export async function prunePythonBytecodeCache(root: string, options: PruneOptions = {}): Promise<PruneResult> {
  const cutoff = (options.now ?? Date.now()) - (options.maxAgeMs ?? PYTHON_BYTECODE_MAX_AGE_MS)
  const budget = { left: options.maxEntries ?? PYTHON_BYTECODE_PRUNE_MAX_ENTRIES, visited: 0, removed: 0 }

  async function prune(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(ignoring("ENOENT"))
    for (const entry of entries ?? []) {
      if (budget.left <= 0) return
      budget.left -= 1
      budget.visited += 1
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        await prune(path)
        if (budget.left > 0) await rmdir(path).catch(ignoring("ENOENT", "ENOTEMPTY"))
        continue
      }
      if (!entry.isFile()) continue
      const stat = await lstat(path).catch(ignoring("ENOENT"))
      if (stat === undefined || Math.max(stat.atimeMs, stat.mtimeMs) >= cutoff) continue
      await rm(path, { force: true })
      budget.removed += 1
    }
  }

  await prune(root)
  return { visited: budget.visited, removed: budget.removed }
}
