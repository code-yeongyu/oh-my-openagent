import { toolListSha256, type SeedTool, type ShippedSeedCatalogs } from "./mcp-seed-catalog.ts"

export const LOOKUP_INPUT_SCHEMA = {
  type: "object",
  properties: { value: { type: "string" }, limit: { type: "number" } },
  required: ["value"],
}

const SEARCH_INPUT_SCHEMA = {
  type: "object",
  properties: { query: { type: "string" } },
  required: ["query"],
}

const SEARCH_OUTPUT_SCHEMA = {
  type: "object",
  properties: { hits: { type: "number" } },
}

export const SHIPPED_TOOLS: SeedTool[] = [
  {
    name: "lookup",
    description: "Look up a value",
    inputSchema: LOOKUP_INPUT_SCHEMA,
    annotations: { readOnlyHint: true },
  },
  {
    name: "search",
    description: "Search values",
    inputSchema: SEARCH_INPUT_SCHEMA,
    outputSchema: SEARCH_OUTPUT_SCHEMA,
  },
]

// Live tools carry title and _meta too; the projection drops them before comparing.
export const LIVE_TOOLS = [
  {
    name: "lookup",
    title: "Lookup",
    description: "Look up a value",
    inputSchema: LOOKUP_INPUT_SCHEMA,
    annotations: { readOnlyHint: true },
    _meta: { "anthropic/alwaysLoad": true },
  },
  {
    name: "search",
    description: "Search values",
    inputSchema: SEARCH_INPUT_SCHEMA,
    outputSchema: SEARCH_OUTPUT_SCHEMA,
  },
]

export function shippedFor(
  url: string,
  tools: readonly SeedTool[] = SHIPPED_TOOLS,
  overrides: { readonly serverVersion?: string; readonly fetchedAt?: number } = {},
): ShippedSeedCatalogs {
  return {
    fixture: {
      url,
      serverVersion: overrides.serverVersion ?? "1.0.0",
      fetchedAt: overrides.fetchedAt ?? Date.now() - 60_000,
      toolListSha256: toolListSha256(tools),
      tools,
    },
  }
}

export function liveWith(name: string, patch: Record<string, unknown>): unknown[] {
  return LIVE_TOOLS.map((tool) => (tool.name === name ? { ...tool, ...patch } : tool))
}
