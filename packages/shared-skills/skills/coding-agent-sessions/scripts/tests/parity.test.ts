// Parity with the Python finder: every scenario captured in goldens/ is replayed through the SDK on the same
// synthetic store and must give the same rows. Rows tied on created_at came back in thread-completion order from
// Python, so rows are compared as sets keyed by platform and id, and the newest-first order is checked on its own
// (per query group for a search: the merged list follows the query order).
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseJson, type Json, asMap, asList, asText } from "../src/json.ts"
import { sessionsGet, sessionsList, sessionsSearch } from "../src/ops.ts"
import type { Runtime } from "../src/runtime.ts"
import { buildFixtureStore, type FixtureStore, ROOT_PLACEHOLDER } from "./support/fixture-store.ts"
import { LEGACY_SCENARIOS, type LegacyScenario } from "./support/legacy-scenarios.ts"

let workDir = ""
let store: FixtureStore
let runtime: Runtime

beforeAll(() => {
  workDir = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "cas-parity-"))
  store = buildFixtureStore(join(workDir, "store"))
  runtime = {
    env: { home: store.home, get: (name) => store.env[name] },
    exec: async () => undefined,
    nowMs: () => Date.UTC(2026, 10, 29),
    defaultWorkers: 8,
  }
})

afterAll(() => rmSync(workDir, { recursive: true, force: true }))

type Parsed = {
  source: string[]
  root: string[]
  query: string[]
  positional: string[]
  flags: Map<string, string>
  includeSubagents: boolean
}

function parseArgs(args: readonly string[]): Parsed {
  const parsed: Parsed = { source: [], root: [], query: [], positional: [], flags: new Map(), includeSubagents: false }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? ""
    const value = args[index + 1] ?? ""
    if (arg === "--include-subagents") parsed.includeSubagents = true
    else if (arg === "--platform") parsed.source.push(value)
    else if (arg === "--root") parsed.root.push(value === "<OPENCODE_FILES>" ? store.opencodeFiles : value)
    else if (arg === "--query") parsed.query.push(value)
    else if (arg.startsWith("--")) parsed.flags.set(arg.slice(2), value)
    else {
      parsed.positional.push(arg)
      continue
    }
    if (arg !== "--include-subagents") index += 1
  }
  return parsed
}

/**
 * The goldens were captured on Linux with the store root replaced by ROOT_PLACEHOLDER. A path under the store is
 * native on each platform (backslashes on Windows, as the Python finder printed it there), so the root is replaced
 * inside each string and the rest of that string is written with `/`.
 */
function underPlaceholder(value: Json): Json {
  if (typeof value === "string")
    return value.includes(store.root) ? value.split(store.root).join(ROOT_PLACEHOLDER).replaceAll("\\", "/") : value
  if (Array.isArray(value)) return value.map(underPlaceholder)
  const map = asMap(value)
  if (map === undefined) return value
  return Object.fromEntries(Object.entries(map).map(([key, item]) => [key, underPlaceholder(item)]))
}

async function replay(scenario: LegacyScenario): Promise<Json> {
  const args = parseArgs(scenario.args)
  const narrowing = {
    source: args.source,
    root: args.root,
    since: args.flags.get("from"),
    until: args.flags.get("to"),
    cwd: args.flags.get("cwd"),
    model: args.flags.get("model"),
    limit: args.flags.has("limit") ? Number(args.flags.get("limit")) : undefined,
    includeSubagents: args.includeSubagents,
  }
  const result =
    scenario.command === "list"
      ? await sessionsList(narrowing, runtime)
      : scenario.command === "find"
        ? await sessionsSearch(
            { ...narrowing, query: args.query.length > 0 ? args.query : [args.positional.join(" ")] },
            runtime,
          )
        : await sessionsGet({ source: args.source, root: args.root, session: args.positional }, runtime)
  return underPlaceholder(parseJson(JSON.stringify(result)) ?? null)
}

function withoutHints(value: Json): Json {
  if (Array.isArray(value)) return value.map(withoutHints)
  const map = asMap(value)
  if (map === undefined) return value
  return Object.fromEntries(
    Object.entries(map)
      .filter(([key]) => key !== "detail_hint" && key !== "kind")
      .map(([key, item]) => [key, withoutHints(item)]),
  )
}

function keyOf(row: Json): string {
  const map = asMap(row)
  const session = asMap(map?.["session"]) ?? map
  return `${asText(session?.["platform"]) ?? ""}:${asText(session?.["id"]) ?? ""}`
}

function bySession(rows: Json | undefined): Json[] {
  return [...(asList(rows) ?? [])].map(withoutHints).sort((left, right) => keyOf(left).localeCompare(keyOf(right)))
}

function createdOrder(rows: Json | undefined): string[] {
  return (asList(rows) ?? []).map((row) => asText(asMap(row)?.["created_at"]) ?? "")
}

describe("parity with the Python finder on the 22 captured scenarios", () => {
  for (const scenario of LEGACY_SCENARIOS) {
    test(`${scenario.name}: the SDK returns the rows the Python finder returned`, async () => {
      // given
      const golden =
        asMap(parseJson(readFileSync(join(import.meta.dir, "goldens", `${scenario.name}.json`), "utf8")) ?? null) ?? {}

      // when
      const actual = asMap(await replay(scenario)) ?? {}

      // then
      expect(actual["kind"]).toBe("ok")
      expect(actual["count"]).toEqual(golden["count"])
      expect(bySession(actual["results"])).toEqual(bySession(golden["results"]))
      const groups = (value: Json | undefined) =>
        (asList(value) ?? []).map((group) => ({
          query: asText(asMap(group)?.["query"]),
          count: asMap(group)?.["count"],
          results: bySession(asMap(group)?.["results"]),
        }))
      const sortByQuery = <T extends { query: string | undefined }>(items: T[]) =>
        items.sort((a, b) => (a.query ?? "").localeCompare(b.query ?? ""))
      expect(sortByQuery(groups(actual["queries"]))).toEqual(sortByQuery(groups(golden["queries"])))
      const ordered =
        scenario.command === "find"
          ? (asList(actual["queries"]) ?? []).map((group) => asMap(group)?.["results"])
          : [actual["results"]]
      for (const rows of ordered) {
        const order = createdOrder(rows)
        expect(order).toEqual([...order].sort().reverse())
      }
    })
  }
})
