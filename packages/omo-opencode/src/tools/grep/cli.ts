import { spawn, type SpawnOptions, type SpawnedProcess } from "../../shared/bun-spawn-shim"
import { resolveGrepCli, type ResolvedCli, type GrepBackend, DEFAULT_RG_THREADS } from "../../shared/ripgrep-cli"
import {
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_FILESIZE,
  DEFAULT_MAX_COUNT,
  DEFAULT_MAX_COLUMNS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_OUTPUT_BYTES,
  RG_SAFETY_FLAGS,
  GREP_SAFETY_FLAGS,
} from "./constants"
import type { GrepOptions, GrepMatch, GrepResult, CountResult } from "./types"
import { rgSemaphore } from "../shared/semaphore"
import { collectSearchProcessOutput } from "../shared/search-process-output"

export type SearchProcessSpawner = (command: string[], options?: SpawnOptions) => SpawnedProcess

function buildRgArgs(options: GrepOptions): string[] {
  const args: string[] = [
    ...RG_SAFETY_FLAGS,
    `--threads=${Math.min(options.threads ?? DEFAULT_RG_THREADS, DEFAULT_RG_THREADS)}`,
    `--max-depth=${Math.min(options.maxDepth ?? DEFAULT_MAX_DEPTH, DEFAULT_MAX_DEPTH)}`,
    `--max-filesize=${options.maxFilesize ?? DEFAULT_MAX_FILESIZE}`,
    `--max-count=${Math.min(options.maxCount ?? DEFAULT_MAX_COUNT, DEFAULT_MAX_COUNT)}`,
    `--max-columns=${Math.min(options.maxColumns ?? DEFAULT_MAX_COLUMNS, DEFAULT_MAX_COLUMNS)}`,
  ]

  if (options.context !== undefined && options.context > 0) {
    args.push(`-C${Math.min(options.context, 10)}`)
  }

  if (options.caseSensitive) args.push("--case-sensitive")
  if (options.wholeWord) args.push("-w")
  if (options.fixedStrings) args.push("-F")
  if (options.multiline) args.push("-U")
  if (options.hidden) args.push("--hidden")
  if (options.noIgnore) args.push("--no-ignore")

  if (options.fileType?.length) {
    for (const type of options.fileType) {
      args.push(`--type=${type}`)
    }
  }

  if (options.globs) {
    for (const glob of options.globs) {
      args.push(`--glob=${glob}`)
    }
  }

  if (options.excludeGlobs) {
    for (const glob of options.excludeGlobs) {
      args.push(`--glob=!${glob}`)
    }
  }

  if (options.outputMode === "files_with_matches") {
    args.push("--files-with-matches")
  } else if (options.outputMode === "count") {
    args.push("--count")
  }

  return args
}

// grep matches --include and --exclude with fnmatch, which has no {a,b} alternation.
function expandBraces(glob: string): string[] {
  const group = glob.match(/^(.*?)\{([^{}]*)\}(.*)$/)
  if (!group) return [glob]
  const [, prefix, alternatives, suffix] = group
  return alternatives.split(",").flatMap((alternative) => expandBraces(`${prefix}${alternative}${suffix}`))
}

function buildGrepArgs(options: GrepOptions): string[] {
  // -I skips binary files, as rg does.
  const args: string[] = [...GREP_SAFETY_FLAGS, "-r", "-I", options.fixedStrings ? "-F" : "-E"]

  if (options.context !== undefined && options.context > 0) {
    args.push(`-C${Math.min(options.context, 10)}`)
  }

  if (!options.caseSensitive) args.push("-i")
  if (options.wholeWord) args.push("-w")
  if (options.outputMode === "files_with_matches") args.push("-l")

  if (options.globs?.length) {
    for (const glob of options.globs.flatMap(expandBraces)) {
      args.push(`--include=${glob}`)
    }
  }

  if (options.excludeGlobs?.length) {
    for (const glob of options.excludeGlobs.flatMap(expandBraces)) {
      args.push(`--exclude=${glob}`)
    }
  }

  args.push("--exclude-dir=.git", "--exclude-dir=node_modules")

  return args
}

function buildArgs(options: GrepOptions, backend: GrepBackend): string[] {
  return backend === "rg" ? buildRgArgs(options) : buildGrepArgs(options)
}

function parseOutput(output: string, filesOnly = false): GrepMatch[] {
  if (!output.trim()) return []

  const matches: GrepMatch[] = []
  const lines = output.split("\n")

  for (let line of lines) {
    line = line.replace(/\r$/, "")
    if (!line.trim()) continue

    if (filesOnly) {
      // --files-with-matches outputs only file paths, one per line
      matches.push({
        file: line.trim(),
        line: 0,
        text: "",
      })
      continue
    }

    // Handle Windows drive-letter paths (e.g. C:\path\file.ts:42:content)
    const match = line.match(/^([A-Za-z]:[\\\/].*?|.+?):(\d+):(.*)$/)
    if (match) {
      matches.push({
        file: match[1],
        line: parseInt(match[2], 10),
        text: match[3],
      })
    }
  }

  return matches
}

function parseCountOutput(output: string): CountResult[] {
  if (!output.trim()) return []

  const results: CountResult[] = []
  const lines = output.split("\n")

  for (let line of lines) {
    line = line.replace(/\r$/, "")
    if (!line.trim()) continue

    const match = line.match(/^([A-Za-z]:[\\\/].*?|.+?):(\d+)$/)
    // Unlike rg, grep -c also lists the files without a match.
    if (match && match[2] !== "0") {
      results.push({
        file: match[1],
        count: parseInt(match[2], 10),
      })
    }
  }

  return results
}

export async function runRg(
  options: GrepOptions,
  resolvedCli?: ResolvedCli,
  processSpawner: SearchProcessSpawner = spawn,
): Promise<GrepResult> {
  await rgSemaphore.acquire()
  try {
    return await runRgInternal(options, resolvedCli, processSpawner)
  } finally {
    rgSemaphore.release()
  }
}

async function runRgInternal(
  options: GrepOptions,
  resolvedCli?: ResolvedCli,
  processSpawner: SearchProcessSpawner = spawn,
): Promise<GrepResult> {
  const cli = resolvedCli ?? resolveGrepCli()
  const args = buildArgs(options, cli.backend)
  const timeout = Math.min(options.timeout ?? DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)

  if (cli.backend === "rg") {
    args.push("--", options.pattern)
  } else {
    args.push("-e", options.pattern)
  }

  const paths = options.paths?.length ? options.paths : ["."]
  args.push(...paths)
  try {
    const proc = processSpawner([cli.path, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    })

    // #3919: Read stdout/stderr with Buffer concat instead of Response(stream).text().
    const { stdout, stderr, exitCode } = await collectSearchProcessOutput(
      proc,
      timeout,
      `Search timeout after ${timeout}ms`,
    )

    const truncated = stdout.length >= DEFAULT_MAX_OUTPUT_BYTES
    const outputToProcess = truncated ? stdout.substring(0, DEFAULT_MAX_OUTPUT_BYTES) : stdout

    if (exitCode > 1 && stderr.trim()) {
      return {
        matches: [],
        totalMatches: 0,
        filesSearched: 0,
        truncated: false,
        error: stderr.trim(),
      }
    }

    const matches = parseOutput(outputToProcess, options.outputMode === "files_with_matches")
    const limited = options.headLimit && options.headLimit > 0 ? matches.slice(0, options.headLimit) : matches
    const filesSearched = new Set(limited.map((m) => m.file)).size

    return {
      matches: limited,
      totalMatches: limited.length,
      filesSearched,
      truncated: truncated || (options.headLimit ? matches.length > options.headLimit : false),
    }
  } catch (e) {
    return {
      matches: [],
      totalMatches: 0,
      filesSearched: 0,
      truncated: false,
      error: e instanceof Error ? e.message : String(e),
    }
  }
}

export async function runRgCount(
  options: Omit<GrepOptions, "context">,
  resolvedCli?: ResolvedCli,
  processSpawner: SearchProcessSpawner = spawn,
): Promise<CountResult[]> {
  await rgSemaphore.acquire()
  try {
    return await runRgCountInternal(options, resolvedCli, processSpawner)
  } finally {
    rgSemaphore.release()
  }
}

async function runRgCountInternal(
  options: Omit<GrepOptions, "context">,
  resolvedCli?: ResolvedCli,
  processSpawner: SearchProcessSpawner = spawn,
): Promise<CountResult[]> {
  const cli = resolvedCli ?? resolveGrepCli()
  const args = buildArgs({ ...options, context: 0 }, cli.backend)

  if (cli.backend === "rg") {
    args.push("--count", "--", options.pattern)
  } else {
    args.push("-c", "-e", options.pattern)
  }

  const paths = options.paths?.length ? options.paths : ["."]
  args.push(...paths)

  const timeout = Math.min(options.timeout ?? DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS)
  try {
    const proc = processSpawner([cli.path, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    })

    // #3919: Count mode uses the same Node-safe stream reader as normal grep.
    const { stdout, stderr, exitCode } = await collectSearchProcessOutput(
      proc,
      timeout,
      `Search timeout after ${timeout}ms`,
    )
    if (exitCode > 1 && stderr.trim()) {
      throw new Error(stderr.trim())
    }
    return parseCountOutput(stdout)
  } catch (e) {
    throw new Error(`Count search failed: ${e instanceof Error ? e.message : String(e)}`)
  }
}
