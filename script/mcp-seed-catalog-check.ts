import {
  canonicalJson,
  isRecord,
  readShippedSeedCatalogs,
  toolListSha256,
  type SeedCatalog,
  type SeedTool,
  type ShippedSeedCatalog,
  type ShippedSeedCatalogs,
} from "./mcp-seed-catalog.ts"
import { fetchLiveToolList, type LiveFetchOptions } from "./mcp-seed-catalog-live.ts"

function truncate(text: string, max = 180): string {
  return text.length <= max ? text : `${text.slice(0, max - 3)}...`
}

// The runner reads commands from the output: "::name::" at the start of a line and "##[name]" anywhere in one. Escaped,
// server text can neither start a line nor carry a marker.
export function escapeWorkflowText(text: string): string {
  return text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A").replaceAll("##[", "## [")
}

function workflowCommandLine(level: "error" | "warning" | "notice", message: string): string {
  return `::${level}::${escapeWorkflowText(message)}`
}

function describeJsonDiff(shipped: unknown, live: unknown, path: string, lines: string[]): void {
  if (lines.length >= 24) return
  if (canonicalJson(shipped) === canonicalJson(live)) return
  if (isRecord(shipped) && isRecord(live)) {
    const keys = [...new Set([...Object.keys(shipped), ...Object.keys(live)])].sort()
    for (const key of keys) {
      if (lines.length >= 24) {
        lines.push(`${path || "$"}: ... more differences omitted`)
        return
      }
      const child = path.length === 0 ? key : `${path}.${key}`
      if (!(key in shipped)) lines.push(`${child}: added, live ${truncate(canonicalJson(live[key]))}`)
      else if (!(key in live)) lines.push(`${child}: removed, shipped ${truncate(canonicalJson(shipped[key]))}`)
      else describeJsonDiff(shipped[key], live[key], child, lines)
    }
    return
  }
  if (Array.isArray(shipped) && Array.isArray(live)) {
    if (shipped.length !== live.length) lines.push(`${path}: length ${shipped.length} -> ${live.length}`)
    const shared = Math.min(shipped.length, live.length)
    for (let index = 0; index < shared; index += 1) {
      describeJsonDiff(shipped[index], live[index], `${path}[${index}]`, lines)
    }
    return
  }
  lines.push(`${path}: shipped ${truncate(canonicalJson(shipped))} -> live ${truncate(canonicalJson(live))}`)
}

export interface SeedComparison {
  readonly failures: readonly string[]
  readonly warnings: readonly string[]
}

// Compares what the engine's sameToolShape compares (name, inputSchema, outputSchema); a description change warns.
function compareSeedCatalog(
  shipped: SeedCatalog,
  live: { readonly serverVersion: string; readonly tools: readonly SeedTool[] },
): SeedComparison {
  const failures: string[] = []
  const warnings: string[] = []
  const shippedTools = new Map(shipped.tools.map((tool) => [tool.name, tool]))
  const liveTools = new Map(live.tools.map((tool) => [tool.name, tool]))
  const names = [...new Set([...shippedTools.keys(), ...liveTools.keys()])].sort()
  for (const name of names) {
    const shippedTool = shippedTools.get(name)
    const liveTool = liveTools.get(name)
    if (shippedTool !== undefined && liveTool === undefined) {
      failures.push(`tool "${name}" is in the shipped list but missing from the live list`)
      continue
    }
    if (shippedTool === undefined && liveTool !== undefined) {
      failures.push(`tool "${name}" is in the live list but missing from the shipped list`)
      continue
    }
    if (shippedTool === undefined || liveTool === undefined) continue
    const schemaPairs: ReadonlyArray<readonly [string, unknown, unknown]> = [
      ["inputSchema", shippedTool.inputSchema, liveTool.inputSchema],
      ["outputSchema", shippedTool.outputSchema, liveTool.outputSchema],
    ]
    for (const [field, shippedValue, liveValue] of schemaPairs) {
      if (canonicalJson(shippedValue) === canonicalJson(liveValue)) continue
      const lines: string[] = []
      describeJsonDiff(shippedValue, liveValue, field, lines)
      failures.push(`tool "${name}" ${field} changed:\n${lines.map((line) => `  ${line}`).join("\n")}`)
    }
    if ((shippedTool.description ?? "") !== (liveTool.description ?? "")) {
      warnings.push(
        `tool "${name}" description changed (the engine compares name, inputSchema and outputSchema; refresh the seed when convenient)`,
      )
    }
  }
  if (live.serverVersion.length > 0 && live.serverVersion !== shipped.serverVersion) {
    warnings.push(`serverVersion changed: shipped ${shipped.serverVersion} -> live ${live.serverVersion}`)
  }
  return { failures, warnings }
}

export interface SeedCheckResult {
  readonly server: string
  readonly url: string
  readonly outcome: "pass" | "warn" | "fail"
  readonly confirmedDifference: boolean
  readonly failures: readonly string[]
  readonly warnings: readonly string[]
  readonly summary: string
}

export interface SeedCheckOptions extends LiveFetchOptions {
  readonly now?: () => number
  readonly emergency?: boolean
}

async function checkSeedServer(
  name: string,
  shipped: ShippedSeedCatalog,
  options: SeedCheckOptions = {},
): Promise<SeedCheckResult> {
  const now = options.now ?? Date.now
  const live = await fetchLiveToolList(shipped.url, options)
  const baseWarnings: string[] = []
  if (shipped.fetchedAt > now()) {
    baseWarnings.push(
      `shipped fetchedAt ${new Date(shipped.fetchedAt).toISOString()} is in the future; the engine never lets a future-dated seed beat a saved list`,
    )
  }
  if (live.kind === "warning") {
    return {
      server: name,
      url: shipped.url,
      outcome: "warn",
      confirmedDifference: false,
      failures: [],
      warnings: [...baseWarnings, `live check did not get a confirmed tool list: ${live.reason}`],
      summary: "no confirmed difference; not blocking the release",
    }
  }
  const comparison = compareSeedCatalog(shipped, live)
  const confirmedDifference = comparison.failures.length > 0
  const summary = `${live.tools.length} tools, live sha256 ${toolListSha256(live.tools)}`
  if (confirmedDifference && options.emergency === true) {
    return {
      server: name,
      url: shipped.url,
      outcome: "warn",
      confirmedDifference,
      failures: [],
      warnings: [...baseWarnings, ...comparison.warnings, ...comparison.failures],
      summary,
    }
  }
  const warnings = [...baseWarnings, ...comparison.warnings]
  const outcome = confirmedDifference ? "fail" : warnings.length > 0 ? "warn" : "pass"
  return {
    server: name,
    url: shipped.url,
    outcome,
    confirmedDifference,
    failures: comparison.failures,
    warnings,
    summary,
  }
}

export interface SeedCatalogCheckRun {
  readonly exitCode: 0 | 1
  readonly results: readonly SeedCheckResult[]
  readonly output: readonly string[]
}

export async function checkShippedCatalogs(
  shipped: ShippedSeedCatalogs,
  options: SeedCheckOptions = {},
): Promise<SeedCatalogCheckRun> {
  const names = Object.keys(shipped).sort()
  if (names.length === 0) throw new Error("the shipped seed catalog file lists no servers")
  const results: SeedCheckResult[] = []
  const output: string[] = []
  for (const name of names) {
    const entry = shipped[name]
    if (entry === undefined) continue
    const result = await checkSeedServer(name, entry, options)
    results.push(result)
    for (const warning of result.warnings) output.push(workflowCommandLine("warning", `${name}: ${warning}`))
    for (const failure of result.failures) output.push(workflowCommandLine("error", `${name}: ${failure}`))
    if (result.outcome === "pass") {
      output.push(workflowCommandLine("notice", `${name}: live tool list matches the shipped seed (${result.summary})`))
    } else if (result.outcome === "fail") {
      output.push(
        workflowCommandLine(
          "error",
          `${name}: the live tool list differs from the shipped seed (${result.summary}); refresh it with bun script/refresh-mcp-seed-catalogs.ts`,
        ),
      )
    } else if (result.confirmedDifference) {
      output.push(
        workflowCommandLine(
          "warning",
          `${name}: the live tool list differs from the shipped seed (${result.summary}); emergency release: reported as a warning only; refresh it with bun script/refresh-mcp-seed-catalogs.ts`,
        ),
      )
    } else {
      output.push(workflowCommandLine("notice", `${name}: no confirmed difference (${result.summary})`))
    }
  }
  const exitCode = results.some((result) => result.outcome === "fail") ? 1 : 0
  return { exitCode, results, output }
}

export async function runSeedCatalogCheck(
  options: {
    readonly sourceRef?: string
    readonly repoRoot?: string
    readonly fetchImpl?: typeof fetch
    readonly timeoutMs?: number
    readonly maxPages?: number
    readonly emergency?: boolean
    readonly now?: () => number
  } = {},
): Promise<SeedCatalogCheckRun> {
  const shipped = readShippedSeedCatalogs({ sourceRef: options.sourceRef, repoRoot: options.repoRoot })
  if (shipped === undefined) {
    return {
      exitCode: 0,
      results: [],
      output: [workflowCommandLine("notice", `${options.sourceRef} ships no MCP seed catalogs; nothing to compare`)],
    }
  }
  return checkShippedCatalogs(shipped, options)
}
