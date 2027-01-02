// The SDK operations: inputs are checked once at this boundary, then the ported scan and payload code runs.
// Refusals come back as `{ kind: "error" }` results, never as thrown errors.
import { expandHome } from "./fsx.ts"
import {
  applyFilter,
  byCreatedDesc,
  type GetPayload,
  getPayload,
  type ListPayload,
  listPayload,
  type SearchPayload,
  searchPayload,
} from "./finder.ts"
import { fail, ok, type Ok, type OpError } from "./results.ts"
import type { Runtime } from "./runtime.ts"
import { SOURCE_ALIASES, SOURCE_IDS, scan, selectSources, type SourceId } from "./scanners.ts"
import { dateBound } from "./time.ts"
import type { ScanContext, Session } from "./types.ts"

export type ScopeInput = {
  readonly source?: readonly string[] | undefined
  readonly root?: readonly string[] | undefined
  readonly workers?: number | undefined
}

export type ListInput = ScopeInput & {
  readonly since?: string | undefined
  readonly until?: string | undefined
  readonly cwd?: string | undefined
  readonly model?: string | undefined
  readonly limit?: number | undefined
  readonly includeSubagents?: boolean | undefined
}

export type SearchInput = ListInput & { readonly query: readonly string[] }
export type GetInput = ScopeInput & { readonly session: readonly string[] }

export type SourcesResult = Ok<{
  readonly sources: readonly { readonly source: SourceId; readonly aliases: readonly string[] }[]
}>
export type ListResult = Ok<ListPayload> | OpError
export type SearchResult = Ok<SearchPayload> | OpError
export type GetResult = Ok<GetPayload> | OpError

type Scanned = { readonly kind: "scanned"; readonly sessions: readonly Session[] }

export function sourcesList(): SourcesResult {
  return ok({
    sources: SOURCE_IDS.map((source) => ({
      source,
      aliases: Object.entries(SOURCE_ALIASES)
        .filter(([, target]) => target === source)
        .map(([alias]) => alias),
    })),
  })
}

async function scanScope(input: ScopeInput, runtime: Runtime): Promise<Scanned | OpError> {
  const selection = selectSources(input.source ?? [])
  if (selection.kind === "comma")
    return fail(
      "invalid_input",
      `source "${selection.name}" holds a comma`,
      'Pass one source per value: source: ["senpi", "opencode"].',
    )
  if (selection.kind === "unknown")
    return fail(
      "unknown_source",
      `unknown source ${selection.names.join(", ")}`,
      "Call sources.list for the source ids and aliases.",
    )
  const workers = input.workers ?? runtime.defaultWorkers
  if (!Number.isInteger(workers) || workers < 1)
    return fail("invalid_input", "workers must be a positive integer", "Omit workers or pass 1 or more.")
  const ctx: ScanContext = {
    env: runtime.env,
    exec: runtime.exec,
    roots: (input.root ?? []).map((root) => expandHome(root, runtime.env.home)),
    workers,
  }
  return { kind: "scanned", sessions: byCreatedDesc(await scan(ctx, selection.sources)) }
}

type Narrowed = {
  readonly kind: "narrowed"
  readonly all: readonly Session[]
  readonly filtered: readonly Session[]
  readonly limit: number
}

async function narrow(input: ListInput, runtime: Runtime): Promise<Narrowed | OpError> {
  const now = runtime.nowMs()
  const startMs = input.since === undefined ? undefined : dateBound(input.since, "start", now)
  const endMs = input.until === undefined ? undefined : dateBound(input.until, "end", now)
  if (input.since !== undefined && startMs === undefined) return badBound("since", input.since)
  if (input.until !== undefined && endMs === undefined) return badBound("until", input.until)
  const limit = input.limit ?? 20
  if (!Number.isInteger(limit) || limit < 0)
    return fail("invalid_input", "limit must be a whole number of 0 or more", "Pass limit: 20.")
  const scanned = await scanScope(input, runtime)
  if (scanned.kind === "error") return scanned
  const filtered = applyFilter(scanned.sessions, { startMs, endMs, cwd: input.cwd, model: input.model })
  return { kind: "narrowed", all: scanned.sessions, filtered, limit }
}

function badBound(field: string, value: string): OpError {
  return fail(
    "invalid_input",
    `${field} "${value}" is not a date`,
    "Use YYYY, YYYY-MM, YYYY-MM-DD, today, yesterday or Nd (e.g. 7d).",
  )
}

export async function sessionsList(input: ListInput, runtime: Runtime): Promise<ListResult> {
  const narrowed = await narrow(input, runtime)
  if (narrowed.kind === "error") return narrowed
  return ok(listPayload(narrowed.filtered, narrowed.all, narrowed.limit, input.includeSubagents === true))
}

export async function sessionsSearch(input: SearchInput, runtime: Runtime): Promise<SearchResult> {
  const queries = input.query.map((query) => query.trim()).filter((query) => query !== "")
  if (queries.length === 0)
    return fail(
      "empty_query",
      "search needs at least one non-empty query",
      'Pass query: ["words"], or use sessions.list.',
    )
  const narrowed = await narrow(input, runtime)
  if (narrowed.kind === "error") return narrowed
  return ok(searchPayload(narrowed.filtered, narrowed.all, queries, narrowed.limit, input.includeSubagents === true))
}

export async function sessionsGet(input: GetInput, runtime: Runtime): Promise<GetResult> {
  const ids = input.session.filter((id) => id !== "")
  if (ids.length === 0)
    return fail(
      "invalid_input",
      "get needs at least one session id",
      'Pass session: ["<id or id prefix>"] from a list or search row.',
    )
  const scanned = await scanScope(input, runtime)
  if (scanned.kind === "error") return scanned
  const payload = await getPayload(scanned.sessions, ids)
  return "kind" in payload ? payload : ok(payload)
}

export async function resolveOne(
  input: ScopeInput & { readonly session: string },
  runtime: Runtime,
): Promise<Session | OpError> {
  const scanned = await scanScope(input, runtime)
  if (scanned.kind === "error") return scanned
  const exact = scanned.sessions.filter((item) => item.id === input.session)
  const found = exact.length > 0 ? exact : scanned.sessions.filter((item) => item.id.startsWith(input.session))
  const [first, second] = found
  if (first === undefined)
    return fail(
      "session_not_found",
      `no session ${input.session}`,
      "Find the id with sessions.search or sessions.list first.",
    )
  if (second !== undefined)
    return fail(
      "ambiguous_session",
      `${input.session} matches ${found.length} sessions: ${found
        .slice(0, 10)
        .map((item) => `${item.platform}:${item.id}`)
        .join(", ")}`,
      "Pass the full id, or narrow with source.",
    )
  return first
}
