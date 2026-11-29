// Every operation of the skill, defined once; cli.ts serves it as a command line and as an MCP server. The SDK
// (sdk.ts) calls the same functions and returns their result unions; here an error result becomes a SurfaceError so
// the command line exits non-zero and MCP marks the reply as an error.
import { defineSurface, op, s, SurfaceError } from "./vendor/surface/index.ts"
import { sessionsGet, sessionsList, sessionsSearch, sourcesList } from "./src/ops.ts"
import type { ErrorCode, Ok, OpError } from "./src/results.ts"
import { defaultRuntime, type Runtime } from "./src/runtime.ts"
import { transcriptRead } from "./src/transcript-read.ts"

const SURFACE_KINDS: Readonly<Record<ErrorCode, string>> = {
  invalid_input: "usage",
  unknown_source: "usage",
  empty_query: "usage",
  session_not_found: "not_found",
  ambiguous_session: "ambiguous",
  transcript_unavailable: "unsupported",
}

function unwrap<T>(result: Ok<T> | OpError): Ok<T> {
  if (result.kind === "error")
    throw new SurfaceError(SURFACE_KINDS[result.error.code], result.error.message, result.error.next_action)
  return result
}

const scope = {
  source: s.optional(
    s.array(s.string(), {
      description:
        "Source ids or aliases (claude, codex, senpi, opencode, agy, omo-harness, ...); one per value. Omit for every source.",
    }),
  ),
  root: s.optional(
    s.array(s.string(), { description: "Extra store roots to scan, for stores outside their default place." }),
  ),
  workers: s.optional(s.integer({ description: "Parallel scans and file reads (default: 4 x cores, 8..64)." })),
}

const narrowing = {
  ...scope,
  since: s.optional(
    s.string({ description: "Created on or after: YYYY, YYYY-MM, YYYY-MM-DD, today, yesterday or Nd (e.g. 7d)." }),
  ),
  until: s.optional(
    s.string({ description: "Created before the end of this day, month or year (same forms as since)." }),
  ),
  cwd: s.optional(s.string({ description: "Case-insensitive substring of the working directory." })),
  model: s.optional(s.string({ description: "Case-insensitive substring of the model." })),
  limit: s.optional(s.integer({ description: "Most rows returned (default 20)." })),
  includeSubagents: s.optional(
    s.boolean({ description: "Also return subagent and child sessions as rows (hidden by default)." }),
  ),
}

export function createSurface(runtime: Runtime) {
  return defineSurface({
    name: "coding-agent-sessions",
    version: "2.0.0",
    description:
      "Find, search and read local coding-agent sessions across Claude, Codex, OpenCode, omo/senpi, agy, omo-harness threads and 20 more agents.",
    instructions:
      "Start narrow: sessions_list or sessions_search with source, since and limit. Read one session with sessions_get, or a slice of its " +
      "transcript with transcript_read. A call without source scans every store on the machine.",
    ops: {
      sources: {
        list: op({
          description: "List the source ids and their aliases. Reads nothing.",
          input: s.object({}),
          annotations: { readOnly: true },
          run: () => sourcesList(),
        }),
      },
      sessions: {
        list: op({
          description: "Sessions newest first, with first and last prompt previews. Scans the selected sources.",
          input: s.object(narrowing),
          annotations: { readOnly: true },
          run: async (input) => unwrap(await sessionsList(input, runtime)),
        }),
        search: op({
          description:
            "Sessions whose metadata or user prompts contain a query; each hit says which field matched. Repeat query for lanes.",
          input: s.object({
            ...narrowing,
            query: s.array(s.string(), { description: "Search text; several values run as separate lanes." }),
          }),
          annotations: { readOnly: true },
          run: async (input) => unwrap(await sessionsSearch(input, runtime)),
        }),
        get: op({
          description:
            "One or more sessions by id or id prefix: full first/last prompt, every event of the transcript, child sessions.",
          input: s.object({
            ...scope,
            session: s.array(s.string(), { description: "Session id or id prefix from a list or search row." }),
          }),
          annotations: { readOnly: true },
          run: async (input) => unwrap(await sessionsGet(input, runtime)),
        }),
      },
      transcript: {
        read: op({
          description:
            "A slice of one JSONL transcript: the newest (tail) or oldest (head) maxBytes, whole events only, with byte offsets. Pass path (from a row) to read only that file; session scans the selected sources first.",
          input: s.object({
            ...scope,
            path: s.optional(s.string({ description: "The row's path: reads only this file." })),
            session: s.optional(
              s.string({ description: "Session id or a unique id prefix (scans the selected sources to find it)." }),
            ),
            from: s.optional(
              s.enum(["tail", "head"], { description: "tail (default): the newest events; head: the oldest." }),
            ),
            maxBytes: s.optional(s.integer({ description: "Bytes to read (default 32768, at most 1048576)." })),
          }),
          annotations: { readOnly: true },
          run: async (input) => unwrap(await transcriptRead(input, runtime)),
        }),
      },
    },
  })
}

export const surface = createSurface(defaultRuntime())
