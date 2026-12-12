// Read-only file helpers with the semantics the sources rely on: pathlib-style glob, existence filtering, the newest-N
// cap, mtime strings, and JSON / JSONL reads where a missing or unreadable file reads as nothing.
import { createReadStream, existsSync, realpathSync, statSync } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { basename, dirname, extname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { type Json, type JsonMap, asMap, parseJson } from "./json.ts"
import { unixNanos } from "./time.ts"

export const MAX_PLATFORM_FILES = 2000

export type GlobKind = "files" | "dirs" | "any"

/** pathlib `root.glob(pattern)`: `*` within one name, `**` across folders, hidden names included. */
export function glob(root: string, pattern: string, kind: GlobKind = "files"): readonly string[] {
  if (!isDir(root)) return []
  const scanner = new Bun.Glob(pattern)
  const found: string[] = []
  for (const relative of scanner.scanSync({
    cwd: root,
    dot: true,
    onlyFiles: kind === "files",
    followSymlinks: true,
  })) {
    const path = join(root, relative)
    if (kind === "dirs" && !isDir(path)) continue
    found.push(path)
  }
  return found.sort()
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch (error) {
    if (error instanceof Error) return false
    throw error
  }
}

/** Keeps the paths that exist, once per real folder (a symlink and its target count once), in order; an empty path
 * never means the working directory. */
export function existing(paths: readonly (string | undefined)[]): readonly string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const path of paths) {
    if (path === undefined || path === "") continue
    if (!existsSync(path)) continue
    const real = realpathSync(path)
    if (seen.has(real)) continue
    seen.add(real)
    result.push(path)
  }
  return result
}

function mtimeNs(path: string): bigint {
  try {
    return statSync(path, { bigint: true }).mtimeNs
  } catch (error) {
    if (error instanceof Error) return 0n
    throw error
  }
}

/** The newest `MAX_PLATFORM_FILES` paths by mtime, newest first; a vanished path sorts as oldest. */
export function recent(paths: readonly string[]): readonly string[] {
  const stamped = paths.map((path) => ({ path, mtime: mtimeNs(path) }))
  stamped.sort((left, right) => (left.mtime === right.mtime ? 0 : left.mtime > right.mtime ? -1 : 1))
  return stamped.slice(0, MAX_PLATFORM_FILES).map((item) => item.path)
}

export async function fileTime(path: string): Promise<string | null> {
  try {
    return unixNanos((await stat(path, { bigint: true })).mtimeNs)
  } catch (error) {
    if (error instanceof Error) return null
    throw error
  }
}

export async function readText(path: string): Promise<string | undefined> {
  try {
    return new TextDecoder("utf-8", { fatal: false }).decode(await readFile(path))
  } catch (error) {
    if (error instanceof Error) return undefined
    throw error
  }
}

export async function readJson(path: string): Promise<Json | undefined> {
  const text = await readText(path)
  return text === undefined ? undefined : parseJson(text)
}

/** Every JSON object line of a JSONL file, streamed; other lines and an unreadable file yield nothing. */
export async function* iterJsonl(path: string): AsyncGenerator<JsonMap> {
  const stream = createReadStream(path, { encoding: "utf8" })
  const lines = createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY })
  try {
    for await (const line of lines) {
      const value = asMap(parseJson(line))
      if (value !== undefined) yield value
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error
  } finally {
    lines.close()
    stream.destroy()
  }
}

export async function firstJsonlRow(path: string): Promise<JsonMap | undefined> {
  for await (const row of iterJsonl(path)) return row
  return undefined
}

export function stem(path: string): string {
  const name = basename(path)
  const ext = extname(name)
  return ext === "" || ext === name ? name : name.slice(0, -ext.length)
}

export function parentName(path: string): string {
  return basename(dirname(path))
}

export function withSuffix(path: string, suffix: string): string {
  return join(dirname(path), `${stem(path)}${suffix}`)
}

/** `stem.split(marker)[-1].split("_")[-1]`: the id part of names such as `rollout-<date>-<id>` or `<ts>_<id>`. */
export function stemId(path: string, marker: string): string {
  return stem(path).split(marker).at(-1)?.split("_").at(-1) ?? ""
}

export function expandHome(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path
}

/** Runs `task` over `items` with at most `workers` in flight; results keep no particular order. */
export async function pool<T, R>(items: readonly T[], workers: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = []
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const item = items[next]
      next += 1
      if (item !== undefined) results.push(await task(item))
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(workers, items.length)) }, lane))
  return results
}
