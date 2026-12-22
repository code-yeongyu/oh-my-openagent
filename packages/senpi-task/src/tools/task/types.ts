import type { TaskRoute } from "../../manager/task-route"
import type { OmoConfig } from "@oh-my-opencode/omo-config-core"

import type { AgentDefinition, SkillInvocationState } from "../../agents"
import type { IsolationDetails, IsolationStartedDetails } from "../../isolation/details"
import type { KernelToolErrorCode } from "../../kernel-tools/contract"
import type { ExecutionModeGate, TaskManager } from "../../manager"
import type {
  EffectiveModelRecord,
  ResolvedModelRecord,
  TaskRunStats,
  TaskStartFailureKind,
  TaskStartFailureReason,
} from "../../state"
import type { TaskToolParamsStatic } from "./params"

// The narrow slice of senpi's ExtensionContext the task tool reads. ExtensionContext satisfies it
// structurally, so the tool stays testable with a tiny fake while the ToolDefinition keeps the full
// senpi context type at its execute() boundary.
export type TaskToolContext = {
  readonly cwd: string
  readonly sessionManager: { getSessionId(): string }
  // The model the parent session runs right now: a category child's last fallback rung (#10750).
  readonly model?: { readonly provider: string; readonly id: string } | undefined
  readonly getPromptCacheSafeWaitSeconds?: () => number | undefined
  // Transient parent JS kernel-tool capability, present only while a live JavaScript eval owns this
  // tool call. Read structurally (readKernelToolsCapability) so the engine pin may predate it.
  readonly kernelTools?: unknown
}

// Parent-session ancestry the tool folds into the child spawn: the child's depth is the parent's
// depth + 1 and the root session is inherited. Absent ancestry means a top-level session (depth 0).
export type TaskAncestry = {
  readonly depth: number
  readonly rootSessionId: string
}

export type ResolveAncestry = (parentSessionId: string) => TaskAncestry | undefined

export type LoadedSkill = {
  readonly name: string
  readonly content: string
  readonly location?: string
}

// v1 load_skills contract: resolve named skills to SKILL.md content and expose a ready-to-prepend
// block plus which names resolved vs went missing (missing names never fail the spawn).
export type SkillResolution = {
  readonly rejected?: readonly { readonly name: string; readonly reason: string }[]
  readonly prepend: string
  readonly resolved: readonly string[]
  readonly missing: readonly string[]
  readonly skills?: readonly LoadedSkill[]
}

export type SkillLoader = (names: readonly string[], cwd: string) => SkillResolution

export type TaskSkillSummary = {
  readonly rejected?: readonly { readonly name: string; readonly reason: string }[]
  readonly requested: readonly string[]
  readonly resolved: readonly string[]
  readonly missing: readonly string[]
}

export type TaskCategoryInfo = {
  readonly name: string
  readonly description?: string
}

export type TaskAgentInfo = {
  readonly name: string
  readonly description?: string
}

export type TaskToolDeps = {
  readonly manager: TaskManager
  readonly omoConfig: OmoConfig
  readonly agents: Readonly<Record<string, AgentDefinition>>
  readonly resolveAncestry?: ResolveAncestry
  readonly loadSkills?: SkillLoader
  // Session-scoped skill-invocation state for plan-gated agents (plan-consultant/plan-reviewer). When absent the
  // invocation gate fails CLOSED: without a resolver there is no proof ulw-plan was invoked.
  readonly resolveSkillInvocations?: (sessionId: string) => SkillInvocationState
  // The names a child of THIS parent already carries (session builtins plus merged custom tools).
  // A kernel-tool grant is decided against them before any child exists; absent falls back to the
  // senpi session builtins (runners/in-process/host-tools.ts).
  readonly resolveChildToolNames?: () => readonly string[]
  // The parent session's ONE resolution of `task.default_execution_mode: "auto"` (the shared-daemon
  // capability check). Absent -> `auto` reads as in-process and the manager decides at spawn.
  readonly executionModeGate?: ExecutionModeGate
}

export type TaskToolMode = "spawn"

type ResolvedSpawnItemBase = {
  readonly isolated?: boolean
  readonly apply?: boolean
  readonly merge?: "patch" | "branch"
  readonly prompt: string
  readonly task_summary?: string
  readonly description?: string
  readonly name?: string
  readonly model?: string
  readonly load_skills: readonly string[]
}

export type ResolvedSpawnItem =
  | (ResolvedSpawnItemBase & { readonly kind: "category"; readonly category: string })
  | (ResolvedSpawnItemBase & { readonly kind: "subagent_type"; readonly subagentType: string })

export type TaskHandleDetails = {
  readonly task_id: string
  readonly run_epoch: number
}

/**
 * Machine-readable outcome of a `tools` request:
 * - "granted": the child was created carrying those wrappers;
 * - "refused": a typed refusal, always with a code (nothing was granted);
 * - "not_delivered": the spawn never started, so the resolved grant reached no child.
 * `granted` is only ever present on the granted status - a failed spawn never claims one.
 *
 * `scoped`/`scope` say whether the closure's nested host calls run CHILD-permissioned: they are
 * present only when the live engine advertises the per-call invoke scope (senpi#1731), and `scope`
 * is the child's effective tool policy this consumer sends with every invoke. The runner recomputes
 * the same policy against the child's real surface before installing the wrappers.
 */
export type TaskKernelToolsDetail = {
  readonly requested: readonly string[]
  readonly status: "granted" | "refused" | "not_delivered"
  readonly granted?: readonly string[]
  readonly scoped?: true
  readonly scope?: { readonly allow: readonly string[]; readonly deny?: readonly string[] }
  readonly error?: { readonly code: KernelToolErrorCode; readonly message: string }
}

export type TaskToolItemDetail = {
  readonly task_id: string
  readonly run_epoch?: number
  readonly task_summary?: string
  readonly name?: string
  readonly nickname?: string
  readonly category?: string
  readonly subagent_type?: string
  readonly model?: string
  readonly resolved_model?: ResolvedModelRecord
  readonly route?: TaskRoute
  readonly status: string
  readonly error_message?: string
  readonly failure_kind?: TaskStartFailureKind | "isolation_unavailable"
  readonly failure_reason?: TaskStartFailureReason
  readonly queue_position?: number
  readonly run_in_background?: boolean
  readonly skills?: TaskSkillSummary
}

export type TaskToolDetails = {
  readonly pause_seq?: number
  readonly task_id: string
  readonly run_epoch?: number
  readonly status: string
  readonly mode: TaskToolMode
  readonly task_summary?: string
  readonly name?: string
  readonly nickname?: string
  readonly category?: string
  readonly subagent_type?: string
  readonly execution_mode?: string
  readonly model?: string
  readonly resolved_model?: ResolvedModelRecord
  // The route the child was started on (omo#10378): provider, model, effort and gateway.
  readonly route?: TaskRoute
  // The model the child actually started on, read from the child itself (#9722).
  readonly effective_model?: EffectiveModelRecord
  readonly fallback_attempts?: readonly ResolvedModelRecord[]
  readonly run_in_background?: boolean
  readonly queue_position?: number
  readonly items?: readonly TaskToolItemDetail[]
  // The runner's typed failure kind when a start failed, so the caller can tell a refused parent
  // kernel-tool grant from a generic runner failure without reading prose.
  readonly failure_kind?: TaskStartFailureKind | "isolation_unavailable"
  readonly failure_reason?: TaskStartFailureReason
  // A settled isolated child reports its merge outcome here; a background start reports only where
  // the child is working, because the merge has not happened yet.
  readonly isolation?: IsolationDetails | IsolationStartedDetails
  readonly reason?: string
  readonly run_stats?: TaskRunStats
  readonly skills?: TaskSkillSummary
  readonly kernel_tools?: TaskKernelToolsDetail
}

export type { TaskToolParamsStatic }
