// The resident Kibitzer's tool surface. Every tool is a member-scoped closure (never a builtin
// passthrough): senpi withholds its builtin grep from children, and only closures can enforce the
// output caps, the per-wake budget, and redaction. The registry is normative - exactly these five
// names, no aliases, no write capability of any kind.

import type { GitMemoryRepo, RecallCorpusCache, RecallNudge } from "@oh-my-opencode/memory-core"

import type { ProjectRecallCorpus } from "../../project-recall-seats"
import type { WakeToolBudget } from "./budget"
import { resolveKibitzerToolCaps, type KibitzerToolCaps } from "./caps"
import { createKibitzerGrepTool, KIBITZER_GREP_TOOL_NAME } from "./grep"
import { createKibitzerMemoryTool, KIBITZER_MEMORY_TOOL_NAME } from "./memory"
import { createKibitzerSidecarNudgeTool, KIBITZER_NUDGE_TOOL_NAME } from "./nudge"
import { createKibitzerReadTool, KIBITZER_READ_TOOL_NAME } from "./read"
import { type AnyKibitzerSidecarTool, okText, rejection, type SidecarToolContext } from "./result"
import {
  createKibitzerSessionEntriesTool,
  KIBITZER_SESSION_ENTRIES_TOOL_NAME,
  type SessionEntrySource,
} from "./session-read"

export { createWakeToolBudget, type WakeToolBudget } from "./budget"
export { DEFAULT_KIBITZER_TOOL_CAPS, type KibitzerToolCaps } from "./caps"
export { MemoryToolOperations } from "./memory"
export type {
  AnyKibitzerSidecarTool,
  KibitzerRejection,
  KibitzerRejectionCode,
  KibitzerSidecarTool,
  KibitzerToolResult,
} from "./result"
export { HIDDEN_SESSION_CUSTOM_TYPES, type SessionEntrySource } from "./session-read"

export const KIBITZER_SIDECAR_TOOL_NAMES = [
  KIBITZER_READ_TOOL_NAME,
  KIBITZER_GREP_TOOL_NAME,
  KIBITZER_SESSION_ENTRIES_TOOL_NAME,
  KIBITZER_MEMORY_TOOL_NAME,
  KIBITZER_NUDGE_TOOL_NAME,
] as const

export type KibitzerSidecarToolName = (typeof KIBITZER_SIDECAR_TOOL_NAMES)[number]

export interface KibitzerSidecarToolsInput {
  /** The primary agent's working directory; `read` and `grep` never leave it. */
  readonly workspaceRoot: string
  /** Whether the parent session itself may read files. Without it the sidecar has no `read` and no `grep`. */
  readonly fileAccess: () => boolean
  /** The session's own file rules, asked for every file the sidecar opens. */
  readonly mayRead: (canonicalPath: string) => boolean
  /** The parent's branch entries, read on demand by `session_entries`. */
  readonly session: SessionEntrySource
  readonly memory: {
    readonly repo: GitMemoryRepo
    readonly cache?: RecallCorpusCache
    /** `memory.recall.query_expansion`; the search accepts no added terms when omitted. */
    readonly queryExpansion?: boolean
    readonly projectCorpora?: () => Promise<readonly ProjectRecallCorpus[]>
  }
  readonly nudge: {
    readonly offered: ReadonlySet<string>
    readonly surfaced: ReadonlySet<string>
    readonly maxItems: number
    readonly accepted: () => RecallNudge[]
  }
  /** The CURRENT wake's budget; the lifecycle swaps it per wake. */
  readonly budget: () => WakeToolBudget
  readonly caps?: Partial<KibitzerToolCaps>
}

export interface KibitzerSidecarTools {
  /** KIBITZER_SIDECAR_TOOL_NAMES in that order, less the file tools of a session without file access. */
  readonly tools: readonly AnyKibitzerSidecarTool[]
  /** Corpus-verified paths returned by memory search this lifetime (nudge-eligible). */
  readonly searchedPaths: ReadonlySet<string>
}

/** The parent can lose its file access while the sidecar lives; the tool then refuses. */
function whileAllowed(tool: AnyKibitzerSidecarTool, allowed: () => boolean): AnyKibitzerSidecarTool {
  return {
    ...tool,
    execute: async (...call) =>
      allowed() ? tool.execute(...call) : rejection("unsupported_operation", "This session has no file access."),
  }
}

export function createKibitzerSidecarTools(input: KibitzerSidecarToolsInput): KibitzerSidecarTools {
  const caps = resolveKibitzerToolCaps(input.caps)
  const searchedPaths = new Set<string>()
  // `grep` asks for a file by running `read` on it: the session's rules decide, and this answers without content or budget.
  const asked = new Set<string>()
  const read = createKibitzerReadTool({
    workspaceRoot: input.workspaceRoot,
    mayRead: input.mayRead,
    caps,
    budget: input.budget,
  })
  const allowedToRead = async (path: string, ctx: SidecarToolContext | undefined): Promise<boolean> => {
    if (ctx === undefined) return false
    asked.add(path)
    try {
      return !(await ctx.executeTool(KIBITZER_READ_TOOL_NAME, { path })).isError
    } finally {
      asked.delete(path)
    }
  }
  const fileTools: readonly AnyKibitzerSidecarTool[] = [
    {
      ...read,
      execute: async (...call: Parameters<typeof read.execute>) =>
        asked.has(call[1].path) ? okText("") : read.execute(...call),
    },
    createKibitzerGrepTool({
      workspaceRoot: input.workspaceRoot,
      mayRead: input.mayRead,
      allowedToRead,
      caps,
      budget: input.budget,
    }),
  ]
  const tools: readonly AnyKibitzerSidecarTool[] = [
    ...(input.fileAccess() ? fileTools.map((tool) => whileAllowed(tool, input.fileAccess)) : []),
    createKibitzerSessionEntriesTool({ session: input.session, caps, budget: input.budget }),
    createKibitzerMemoryTool({
      repo: input.memory.repo,
      ...(input.memory.cache === undefined ? {} : { cache: input.memory.cache }),
      caps,
      budget: input.budget,
      searchedPaths,
      queryExpansion: input.memory.queryExpansion === true,
      ...(input.memory.projectCorpora === undefined ? {} : { projectCorpora: input.memory.projectCorpora }),
    }),
    createKibitzerSidecarNudgeTool({ ...input.nudge, searched: searchedPaths, budget: input.budget }),
  ]
  return { tools, searchedPaths }
}
