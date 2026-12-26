#!/usr/bin/env bun
// Release-path drift check for the built-in MCP seed catalogs (context7, grep_app).
// A confirmed HTTP 200 tool list that differs (name, inputSchema or outputSchema) fails an ordinary release and
// only warns with --warn-only (an emergency release, the tagged child of a release, a LazyCodex-only release); a changed description warns; 429, timeouts, network errors,
// 5xx, an empty list and an unconfirmed paginated list warn and pass in every release.
// Usage: bun script/check-mcp-seed-catalogs.ts [--source <git-ref>] [--timeout-ms <ms>] [--warn-only]

import { runSeedCatalogCheck } from "./mcp-seed-catalog-check.ts"

export interface SeedCheckArgs {
  readonly sourceRef?: string
  readonly timeoutMs?: number
  readonly warnOnly?: true
}

export function parseSeedCheckArgs(argv: readonly string[]): SeedCheckArgs {
  let sourceRef: string | undefined
  let timeoutMs: number | undefined
  let warnOnly = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--source") {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith("--")) throw new Error("--source needs a git ref")
      sourceRef = value
      index += 1
    } else if (arg === "--timeout-ms") {
      const raw = argv[index + 1]
      const value = Number(raw)
      if (raw === undefined || !Number.isFinite(value) || value <= 0) {
        throw new Error("--timeout-ms needs a positive number")
      }
      timeoutMs = value
      index += 1
    } else if (arg === "--warn-only") {
      warnOnly = true
    } else {
      throw new Error(`unknown argument: ${arg}`)
    }
  }
  return {
    ...(sourceRef === undefined ? {} : { sourceRef }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(warnOnly ? { warnOnly: true } : {}),
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const options = parseSeedCheckArgs(argv)
  const run = await runSeedCatalogCheck(options)
  for (const line of run.output) console.log(line)
  return run.exitCode
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)))
