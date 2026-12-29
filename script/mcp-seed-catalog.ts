import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

export const SEED_CATALOG_RELATIVE_PATH = "packages/omo-senpi/src/components/builtin-mcps/seed-catalogs.generated.json"

export const BUILTIN_MCP_SEED_ENDPOINTS = [
  { name: "context7", url: "https://mcp.context7.com/mcp" },
  { name: "grep_app", url: "https://mcp.grep.app" },
] as const

export interface SeedTool {
  readonly name: string
  readonly description?: string
  readonly inputSchema: Record<string, unknown>
  readonly outputSchema?: boolean | Record<string, unknown>
  readonly annotations?: Record<string, unknown>
}

export interface SeedCatalog {
  readonly serverVersion: string
  readonly fetchedAt: number
  readonly tools: readonly SeedTool[]
}

export interface ShippedSeedCatalog extends SeedCatalog {
  readonly url: string
  readonly toolListSha256: string
}

export type ShippedSeedCatalogs = Readonly<Record<string, ShippedSeedCatalog>>

const SHIPPED_CATALOG_KEYS = new Set(["url", "serverVersion", "fetchedAt", "toolListSha256", "tools"])
const SEED_TOOL_KEYS = new Set(["name", "description", "inputSchema", "outputSchema", "annotations"])

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Same canonical form as the engine's canonicalJson: sorted object keys, array order kept.
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`
  }
  return JSON.stringify(value) ?? "undefined"
}

// The engine's SeedToolSchema refuses extra fields; live tools also carry title and _meta, so keep the five.
export function projectSeedTool(rawTool: unknown): SeedTool {
  if (!isRecord(rawTool)) throw new Error("tool entry must be an object")
  const name = rawTool.name
  if (typeof name !== "string" || name.trim().length === 0) throw new Error("tool name must not be blank")
  if (!isRecord(rawTool.inputSchema)) throw new Error(`tool "${name}": inputSchema must be a JSON Schema object`)
  let description: string | undefined
  if (rawTool.description !== undefined) {
    if (typeof rawTool.description !== "string") throw new Error(`tool "${name}": description must be a string`)
    description = rawTool.description
  }
  let outputSchema: boolean | Record<string, unknown> | undefined
  if (rawTool.outputSchema !== undefined) {
    if (typeof rawTool.outputSchema !== "boolean" && !isRecord(rawTool.outputSchema)) {
      throw new Error(`tool "${name}": outputSchema must be a boolean or a JSON Schema object`)
    }
    outputSchema = rawTool.outputSchema
  }
  let annotations: Record<string, unknown> | undefined
  if (rawTool.annotations !== undefined) {
    if (!isRecord(rawTool.annotations)) throw new Error(`tool "${name}": annotations must be an object`)
    annotations = rawTool.annotations
  }
  return {
    name,
    ...(description === undefined ? {} : { description }),
    inputSchema: rawTool.inputSchema,
    ...(outputSchema === undefined ? {} : { outputSchema }),
    ...(annotations === undefined ? {} : { annotations }),
  }
}

function sortedSeedTools(tools: readonly SeedTool[]): SeedTool[] {
  return [...tools].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
}

export function canonicalToolList(tools: readonly SeedTool[]): string {
  return canonicalJson(sortedSeedTools(tools))
}

export function toolListSha256(tools: readonly SeedTool[]): string {
  return createHash("sha256").update(canonicalToolList(tools)).digest("hex")
}

export function parseShippedSeedCatalogs(jsonText: string, label: string): ShippedSeedCatalogs {
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`${label}: ${SEED_CATALOG_RELATIVE_PATH} is not valid JSON: ${detail}`)
  }
  if (!isRecord(parsed)) throw new Error(`${label}: the seed catalog file must be a JSON object keyed by server name`)
  const catalogs: Record<string, ShippedSeedCatalog> = {}
  for (const server of Object.keys(parsed).sort()) {
    const rawEntry = parsed[server]
    if (!isRecord(rawEntry)) throw new Error(`${label}: ${server} must be an object`)
    for (const key of Object.keys(rawEntry)) {
      if (!SHIPPED_CATALOG_KEYS.has(key)) throw new Error(`${label}: ${server} has unknown field "${key}"`)
    }
    const { url, serverVersion, fetchedAt, toolListSha256: recordedSha, tools: rawTools } = rawEntry
    if (typeof url !== "string" || url.trim().length === 0) {
      throw new Error(`${label}: ${server}.url must not be blank`)
    }
    if (typeof serverVersion !== "string" || serverVersion.trim().length === 0) {
      throw new Error(`${label}: ${server}.serverVersion must not be blank`)
    }
    if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt) || fetchedAt <= 0) {
      throw new Error(`${label}: ${server}.fetchedAt must be a positive epoch-ms timestamp`)
    }
    if (typeof recordedSha !== "string" || !/^[0-9a-f]{64}$/.test(recordedSha)) {
      throw new Error(`${label}: ${server}.toolListSha256 must be a lowercase sha256 hex digest`)
    }
    if (!Array.isArray(rawTools) || rawTools.length === 0) {
      throw new Error(`${label}: ${server}.tools must be a non-empty array`)
    }
    const seen = new Set<string>()
    const tools: SeedTool[] = []
    for (const [index, rawTool] of rawTools.entries()) {
      if (isRecord(rawTool)) {
        for (const key of Object.keys(rawTool)) {
          if (!SEED_TOOL_KEYS.has(key)) {
            throw new Error(`${label}: ${server}.tools[${index}] has unknown field "${key}"`)
          }
        }
      }
      let tool: SeedTool
      try {
        tool = projectSeedTool(rawTool)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new Error(`${label}: ${server}.tools[${index}]: ${detail}`)
      }
      if (seen.has(tool.name)) throw new Error(`${label}: ${server}: duplicate tool name "${tool.name}"`)
      seen.add(tool.name)
      tools.push(tool)
    }
    const computedSha = toolListSha256(tools)
    if (computedSha !== recordedSha) {
      throw new Error(
        `${label}: ${server}.toolListSha256 is ${recordedSha} but the shipped tools hash to ${computedSha}`,
      )
    }
    catalogs[server] = { url, serverVersion, fetchedAt, toolListSha256: recordedSha, tools }
  }
  return catalogs
}

/** The shipped lists of the working tree or of a commit; undefined for a commit from before omo shipped any. */
export function readShippedSeedCatalogs(
  options: { readonly sourceRef?: string; readonly repoRoot?: string } = {},
): ShippedSeedCatalogs | undefined {
  const repoRoot = options.repoRoot ?? resolve(import.meta.dir, "..")
  const sourceRef = options.sourceRef?.trim()
  if (sourceRef === undefined || sourceRef.length === 0) {
    const filePath = resolve(repoRoot, SEED_CATALOG_RELATIVE_PATH)
    return parseShippedSeedCatalogs(readFileSync(filePath, "utf8"), "working tree")
  }
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  let text: string
  try {
    if (git("ls-tree", sourceRef, "--", SEED_CATALOG_RELATIVE_PATH).length === 0) return undefined
    text = git("show", `${sourceRef}:${SEED_CATALOG_RELATIVE_PATH}`)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      `cannot read ${SEED_CATALOG_RELATIVE_PATH} at ${sourceRef}; fetch that commit before running the release check (${detail})`,
    )
  }
  return parseShippedSeedCatalogs(text, sourceRef)
}
