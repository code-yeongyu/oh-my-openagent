import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export const MCP_SEED_CATALOGS_FILE = "mcp-seed-catalogs.json"
const SOURCE_SEED_CATALOGS_FILE = "seed-catalogs.generated.json"
const REQUIRED_SERVERS = ["context7", "grep_app"] as const
// The capture file carries url and toolListSha256 beside the engine's seed fields; a tool field the
// engine's SeedToolSchema refuses (additionalProperties: false) is refused here, so a sidecar from
// another build leaves the servers declared without seedCatalog instead of failing the declaration.
const SEED_CATALOG_FIELDS = new Set(["url", "serverVersion", "fetchedAt", "toolListSha256", "tools"])
const SEED_TOOL_FIELDS = new Set(["name", "description", "inputSchema", "outputSchema", "annotations"])

declare const OMO_SENPI_BUNDLED: boolean

export interface BuiltinMcpSeedCatalog {
  readonly serverVersion: string
  readonly fetchedAt: number
  readonly tools: readonly Record<string, unknown>[]
}

export type BuiltinMcpSeedCatalogLoad =
  | { readonly ok: true; readonly catalogs: Readonly<Record<string, BuiltinMcpSeedCatalog>> }
  | { readonly ok: false; readonly reason: string }

export interface BuiltinMcpSeedCatalogLoadOptions {
  readonly filePath?: string
  readonly importerUrl?: string
  readonly bundled?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function refuseUnknownFields(value: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`${label} has unknown field "${key}"`)
  }
}

function readSeedTool(server: string, index: number, tool: unknown): Record<string, unknown> {
  const at = `${server}.tools[${index}]`
  if (!isRecord(tool)) throw new Error(`${at} must be an object`)
  refuseUnknownFields(tool, SEED_TOOL_FIELDS, at)
  if (typeof tool.name !== "string" || tool.name.trim().length === 0) {
    throw new Error(`${at}.name must not be blank`)
  }
  if (tool.description !== undefined && typeof tool.description !== "string") {
    throw new Error(`${at}.description must be a string`)
  }
  if (!isRecord(tool.inputSchema)) throw new Error(`${at}.inputSchema must be a JSON Schema object`)
  if (tool.outputSchema !== undefined && typeof tool.outputSchema !== "boolean" && !isRecord(tool.outputSchema)) {
    throw new Error(`${at}.outputSchema must be a boolean or a JSON Schema object`)
  }
  if (tool.annotations !== undefined && !isRecord(tool.annotations)) {
    throw new Error(`${at}.annotations must be an object`)
  }
  return tool
}

function readSeedCatalog(server: string, raw: unknown): BuiltinMcpSeedCatalog {
  if (!isRecord(raw)) throw new Error(`${server} must be an object`)
  refuseUnknownFields(raw, SEED_CATALOG_FIELDS, server)
  const { serverVersion, fetchedAt, tools } = raw
  if (typeof serverVersion !== "string" || serverVersion.trim().length === 0) {
    throw new Error(`${server}.serverVersion must not be blank`)
  }
  if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt) || fetchedAt <= 0) {
    throw new Error(`${server}.fetchedAt must be a positive epoch-ms timestamp`)
  }
  if (!Array.isArray(tools) || tools.length === 0) throw new Error(`${server}.tools must be a non-empty array`)
  const seen = new Set<string>()
  const declared: Record<string, unknown>[] = []
  for (const [index, tool] of tools.entries()) {
    const checked = readSeedTool(server, index, tool)
    const name = checked.name as string
    if (seen.has(name)) throw new Error(`${server}: duplicate tool name "${name}"`)
    seen.add(name)
    declared.push(checked)
  }
  return { serverVersion, fetchedAt, tools: declared }
}

// The bundled extension reads the sidecar beside omo.js; the source tree reads the generated capture beside this file.
export function resolveBuiltinMcpSeedCatalogPath(
  options: { readonly importerUrl?: string; readonly bundled?: boolean } = {},
): string {
  const bundled = options.bundled ?? (typeof OMO_SENPI_BUNDLED !== "undefined" && OMO_SENPI_BUNDLED)
  const filename = bundled ? MCP_SEED_CATALOGS_FILE : SOURCE_SEED_CATALOGS_FILE
  return join(dirname(fileURLToPath(options.importerUrl ?? import.meta.url)), filename)
}

export function loadBuiltinMcpSeedCatalogs(options: BuiltinMcpSeedCatalogLoadOptions = {}): BuiltinMcpSeedCatalogLoad {
  const filePath = options.filePath ?? resolveBuiltinMcpSeedCatalogPath(options)
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"))
    if (!isRecord(parsed)) throw new Error("the seed catalog file must be a JSON object keyed by server name")
    const catalogs: Record<string, BuiltinMcpSeedCatalog> = {}
    for (const server of REQUIRED_SERVERS) {
      if (!(server in parsed)) throw new Error(`missing "${server}"`)
      catalogs[server] = readSeedCatalog(server, parsed[server])
    }
    return { ok: true, catalogs }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
}
