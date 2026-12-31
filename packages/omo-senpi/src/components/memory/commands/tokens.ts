// bytes/4 system-prompt token estimate over the working-tree system/ directory.
// Shared by `/memfs tokens` and the `/doctor` compile-warn advisory.

import { AGREEMENTS_LOG_PATH } from "@oh-my-opencode/memory-core"
import { readdir, readFile } from "@oh-my-opencode/memory-core/fs"
import { join } from "node:path"

export interface SystemTokenFileEstimate {
  readonly path: string
  readonly bytes: number
  readonly tokens: number
}

export interface SystemTokenEstimate {
  readonly totalBytes: number
  readonly totalTokens: number
  /** Standalone projections, sorted by tokens descending, then path ascending. */
  readonly files: readonly SystemTokenFileEstimate[]
}

async function listMarkdownFiles(dir: string, prefix: string): Promise<string[]> {
  let entries
  try {
    entries = await readdir(join(dir, prefix), { withFileTypes: true })
  } catch {
    return []
  }
  const files: string[] = []
  for (const entry of entries) {
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`
    if (entry.isDirectory()) {
      files.push(...(await listMarkdownFiles(dir, relative)))
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      files.push(relative)
    }
  }
  return files
}

export async function estimateSystemTokens(repoDir: string, asOfMs?: number): Promise<SystemTokenEstimate> {
  const paths = await listMarkdownFiles(repoDir, "system")
  const sources = []
  for (const path of paths) sources.push({ path, content: await readFile(join(repoDir, path), "utf8") })
  try {
    sources.push({ path: AGREEMENTS_LOG_PATH, content: await readFile(join(repoDir, AGREEMENTS_LOG_PATH), "utf8") })
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
  }
  const { measureSystemProjection } = await import("#omo-memory-commands-runtime")
  const { totalBytes, fileSizes } = measureSystemProjection(sources, asOfMs)
  const files = fileSizes().map(({ path, bytes }) => ({ path, bytes, tokens: Math.ceil(bytes / 4) }))
  files.sort((left, right) => right.tokens - left.tokens || left.path.localeCompare(right.path))
  return { totalBytes, totalTokens: Math.ceil(totalBytes / 4), files }
}
