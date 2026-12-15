import type { JsonMap } from "./json.ts"

/** Another source's session that holds the same work, e.g. the native transcript a harness thread drove. */
export type SessionLink = { readonly platform: string; readonly id: string; readonly path: string | null }

/** One normalized session, as every source produces it. Field order and meaning follow the finder's JSON rows. */
export type Session = {
  readonly platform: string
  readonly id: string
  readonly path: string
  readonly cwd: string | null
  readonly createdAt: string | null
  readonly updatedAt: string | null
  readonly provider: string | null
  readonly model: string | null
  readonly firstUserMessage: string
  readonly usage: JsonMap
  readonly parentId: string | null
  readonly agent: string | null
  readonly lastUserMessage: string
  /** Every user prompt the source already parsed, kept for search; null when the source did not read them all. */
  readonly userMessages: readonly string[] | null
  /** Present only on sources that know a linked session (omo-harness threads). */
  readonly links?: readonly SessionLink[]
}

export type SessionInit = Omit<Session, "parentId" | "agent" | "lastUserMessage" | "userMessages"> &
  Partial<Pick<Session, "parentId" | "agent" | "lastUserMessage" | "userMessages">>

export function session(init: SessionInit): Session {
  return {
    ...init,
    parentId: init.parentId ?? null,
    agent: init.agent ?? null,
    lastUserMessage: init.lastUserMessage ?? "",
    userMessages: init.userMessages ?? null,
  }
}

/** The process environment, injected so tests point every source at a synthetic home. */
export type Env = {
  readonly home: string
  get(name: string): string | undefined
}

export type ExecResult = { readonly code: number; readonly stdout: string }

/** Runs one external command (only `opencode` today); `undefined` when it is missing, fails to start or times out. */
export type Exec = (argv: readonly string[], timeoutMs: number) => Promise<ExecResult | undefined>

export type ScanContext = {
  readonly env: Env
  readonly exec: Exec
  /** Extra roots from `root`, `~` already expanded. */
  readonly roots: readonly string[]
  readonly workers: number
}

export type Scanner = (ctx: ScanContext) => Promise<readonly Session[]>
