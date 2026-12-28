#!/usr/bin/env bun
// Refreshes the shipped built-in MCP seed catalogs by hand: one MCP initialize + tools/list round per server,
// no API key, then writes packages/omo-senpi/src/components/builtin-mcps/seed-catalogs.generated.json.
// A 429 or a failed round aborts instead of retrying; a fetchedAt after the current time is refused because
// the engine never lets a future-dated seed beat a saved list.
//
// Usage: bun script/refresh-mcp-seed-catalogs.ts

import { renameSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"

import {
  BUILTIN_MCP_SEED_ENDPOINTS,
  SEED_CATALOG_RELATIVE_PATH,
  toolListSha256,
  type SeedTool,
  type ShippedSeedCatalog,
} from "./mcp-seed-catalog.ts"
import { escapeWorkflowText } from "./mcp-seed-catalog-check.ts"
import { fetchLiveToolList } from "./mcp-seed-catalog-live.ts"

const OUTPUT_PATH = resolve(import.meta.dir, "..", SEED_CATALOG_RELATIVE_PATH)

export interface CapturedSeedServer {
  readonly name: string
  readonly url: string
  readonly serverVersion: string
  readonly fetchedAt: number
  readonly tools: readonly SeedTool[]
}

export function assertFreshFetchedAt(server: string, fetchedAt: number, now: number): void {
  if (!Number.isFinite(fetchedAt) || fetchedAt <= 0) {
    throw new Error(`${server}: fetchedAt must be a positive epoch-ms timestamp`)
  }
  if (fetchedAt > now) {
    throw new Error(
      `${server}: refusing to write a fetchedAt in the future (${new Date(fetchedAt).toISOString()} is after ${new Date(now).toISOString()}); a shipped list dated after now never beats a saved list`,
    )
  }
}

export function renderSeedCatalogFile(captured: readonly CapturedSeedServer[], now: number): string {
  const document: Record<string, ShippedSeedCatalog> = {}
  for (const server of captured) {
    if (server.name in document) throw new Error(`${server.name}: duplicate server entry`)
    if (server.serverVersion.trim().length === 0) throw new Error(`${server.name}: serverVersion must not be blank`)
    if (server.tools.length === 0) throw new Error(`${server.name}: the live list has no tools`)
    assertFreshFetchedAt(server.name, server.fetchedAt, now)
    const seen = new Set<string>()
    for (const tool of server.tools) {
      if (tool.name.trim().length === 0) throw new Error(`${server.name}: tool name must not be blank`)
      if (seen.has(tool.name)) throw new Error(`${server.name}: duplicate tool name "${tool.name}"`)
      seen.add(tool.name)
    }
    document[server.name] = {
      url: server.url,
      serverVersion: server.serverVersion,
      fetchedAt: server.fetchedAt,
      toolListSha256: toolListSha256(server.tools),
      tools: server.tools,
    }
  }
  return `${JSON.stringify(document, null, 2)}\n`
}

async function main(): Promise<number> {
  const captured: CapturedSeedServer[] = []
  for (const endpoint of BUILTIN_MCP_SEED_ENDPOINTS) {
    const live = await fetchLiveToolList(endpoint.url, { timeoutMs: 30_000 })
    if (live.kind === "warning") {
      console.error(`::error::${endpoint.name}: live capture failed: ${escapeWorkflowText(live.reason)}`)
      if (live.httpStatus === 429) {
        console.error("::error::rate limited: wait before the next attempt; do not hammer the server")
      }
      return 1
    }
    if (live.serverVersion.trim().length === 0) {
      console.error(`::error::${endpoint.name}: the live initialize response carries no serverInfo.version`)
      return 1
    }
    const fetchedAt = Date.now()
    captured.push({
      name: endpoint.name,
      url: endpoint.url,
      serverVersion: live.serverVersion,
      fetchedAt,
      tools: live.tools,
    })
    console.log(
      escapeWorkflowText(
        `${endpoint.name}: HTTP ${live.httpStatus}, serverInfo.version ${live.serverVersion}, ${live.tools.length} tools (${live.tools.map((tool) => tool.name).join(", ")}), sha256 ${toolListSha256(live.tools)}, fetchedAt ${new Date(fetchedAt).toISOString()}`,
      ),
    )
  }
  const text = renderSeedCatalogFile(captured, Date.now())
  const temporaryPath = `${OUTPUT_PATH}.tmp`
  writeFileSync(temporaryPath, text)
  renameSync(temporaryPath, OUTPUT_PATH)
  console.log(`wrote ${SEED_CATALOG_RELATIVE_PATH} (${captured.length} servers)`)
  return 0
}

if (import.meta.main) process.exit(await main())
