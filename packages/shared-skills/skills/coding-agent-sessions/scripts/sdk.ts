// The typed SDK: `const { connect } = await import(".../coding-agent-sessions/scripts/sdk.ts"); const cas = connect()`.
// Every call answers `{ kind: "ok", ... }` or `{ kind: "error", error: { code, message, next_action } }`.
import {
  type GetInput,
  type ListInput,
  type ScopeInput,
  type SearchInput,
  sessionsGet,
  sessionsList,
  sessionsSearch,
  sourcesList,
} from "./src/ops.ts"
import { defaultRuntime, type Runtime } from "./src/runtime.ts"
import { type ReadInput, transcriptRead } from "./src/transcript-read.ts"

export type {
  GetInput,
  GetResult,
  ListInput,
  ListResult,
  ScopeInput,
  SearchInput,
  SearchResult,
  SourcesResult,
} from "./src/ops.ts"
export type { ReadInput, ReadResult } from "./src/transcript-read.ts"
export type { MatchReason, SearchRow, SessionRow } from "./src/rows.ts"
export type { ErrorCode, OpError } from "./src/results.ts"
export type { Runtime } from "./src/runtime.ts"
export { createSurface, surface } from "./surface.ts"

export function connect(overrides: Partial<Runtime> = {}) {
  const runtime: Runtime = { ...defaultRuntime(), ...overrides }
  const sessions = {
    list: (input: ListInput = {}) => sessionsList(input, runtime),
    search: (input: SearchInput) => sessionsSearch(input, runtime),
    get: (input: GetInput) => sessionsGet(input, runtime),
  }
  const transcript = { read: (input: ReadInput) => transcriptRead(input, runtime) }
  return {
    sources: { list: () => sourcesList() },
    sessions,
    transcript,
    /** A handle on one session id: `get()` for its details, `head()` / `tail()` for a slice of its transcript. */
    session: (id: string, scope: ScopeInput = {}) => ({
      get: () => sessions.get({ ...scope, session: [id] }),
      head: (maxBytes?: number) => transcript.read({ ...scope, session: id, from: "head", maxBytes }),
      tail: (maxBytes?: number) => transcript.read({ ...scope, session: id, from: "tail", maxBytes }),
    }),
  }
}

export type Client = ReturnType<typeof connect>
