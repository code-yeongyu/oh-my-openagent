import { join } from "node:path"
import type { OmoTaskSettings } from "@oh-my-opencode/omo-config-core"

import { isSpawnSpecV1, type BackgroundMode, type SpawnSpecV1, type TaskRecord, type TaskRecordInput } from "../state"
import type { ResolvedModelRecord } from "../state"
import { resolvedReasoningFields } from "../state/resolved-reasoning"
import type { ManagedChildHandle } from "./child-handle"
import type {
  ManagedStartSpec,
  ManagerStartSpec,
  NicknameWildcardConflict,
  ResolvedChildPlan,
  StartResult,
} from "./types"
import type { ExecutionMode } from "./execution-mode"
import type { createNicknameAllocator } from "./nickname-allocation"
import { wildcardNicknameSet } from "./nickname-model-patterns"
import { MEMBER_EXTENSION_TOOL_NAMES } from "../team/member-tool-names"

// The spec for one attempt of a fallback chain: the rung's OWN model in every field the runner
// and the post-start pin check read (#9722 H1) - a stale resolvedModel from the failed rung would
// make the child reject the fallback it was asked to start.
export function nextRungManagedSpec(
  spec: ManagedStartSpec,
  rung: ResolvedModelRecord,
  options: {
    readonly fallbackModels: readonly ResolvedModelRecord[]
    readonly requestedModel?: ResolvedModelRecord
  },
): ManagedStartSpec {
  return {
    ...spec,
    model: rung.display,
    ...(options.requestedModel === undefined ? {} : { requestedModel: options.requestedModel }),
    resolvedModel: rung,
    fallbackModels: options.fallbackModels,
    ...resolvedReasoningFields(rung),
  }
}

export function nowIso(now: () => number): string {
  return new Date(now()).toISOString()
}

/**
 * The manager's floor for parent kernel tools: a TEAM MEMBER runs out of process and can never
 * reach a parent JavaScript kernel, so a member spec that carries a grant is refused before a
 * record exists - never spawned silently without the tools its caller believes it has.
 */
export function memberKernelToolRefusal(
  spec: ManagerStartSpec,
): Extract<StartResult, { kind: "plan_unresolved" }> | undefined {
  if (spec.team_role !== "member" || spec.kernelTools === undefined) return undefined
  return {
    kind: "plan_unresolved",
    error: {
      code: "invalid_target",
      message:
        "Team members run out of process and cannot reach a parent JavaScript kernel, so they never receive parent kernel tools.",
    },
  }
}

export function reserveTaskNickname(
  spec: ManagerStartSpec,
  plan: ResolvedChildPlan,
  nicknames: OmoTaskSettings["nicknames"],
  allocate: ReturnType<typeof createNicknameAllocator>,
  options: {
    readonly configuredModelIds?: ReadonlySet<string>
    readonly onConflict?: (conflict: NicknameWildcardConflict) => void
  } = {},
): Promise<string | undefined> | undefined {
  if (nicknames === undefined) return undefined
  const agentType = spec.subagent_type ?? plan.agentType
  const category = spec.category ?? plan.category
  const model = plan.resolved_model
  const modelId = model === undefined ? undefined : `${model.provider}/${model.model_id}`
  const exactSet = ownValue(nicknames.models, modelId)
  const preferredSet =
    spec.subagent_type !== undefined || (spec.category === undefined && agentType !== undefined)
      ? ownValue(nicknames.agents, agentType)
      : ownValue(nicknames.categories, category)
  const wildcardSet =
    exactSet !== undefined || modelId === undefined || nicknames.models === undefined
      ? undefined
      : wildcardNicknameSet(nicknames.models, modelId, {
          ...(options.configuredModelIds === undefined ? {} : { configuredModelIds: options.configuredModelIds }),
          ...(preferredSet === undefined ? {} : { preferredSet }),
          defaultSet: nicknames.default,
          ...(options.onConflict === undefined ? {} : { onConflict: options.onConflict }),
        })
  const set = exactSet ?? wildcardSet ?? preferredSet ?? nicknames.default
  if (set === undefined) return undefined
  const pool = ownValue(nicknames.sets, set)
  if (pool === undefined) return undefined
  return allocate({
    set,
    pool,
    parentSessionId: spec.parent_session_id,
    conversationId: spec.root_session_id ?? spec.parent_session_id,
    style: nicknames.occurrence_style,
  })
}

export function buildRecordInput(input: {
  readonly spec: ManagerStartSpec
  readonly plan: ResolvedChildPlan
  readonly name: string
  readonly executionMode: ExecutionMode
  readonly taskSeq: number
  readonly nickname?: string
}): TaskRecordInput {
  const { spec, plan, name, executionMode, taskSeq, nickname } = input
  const agentType = spec.subagent_type ?? plan.agentType
  const category = spec.category ?? plan.category
  const runInBackground = spec.run_in_background === true
  return {
    name,
    ...(nickname === undefined ? {} : { nickname }),
    task_seq: taskSeq,
    // The spawn-time mode. A foreground task later handed off with promoteToBackground becomes
    // "promoted", which notify_on_terminal alone cannot distinguish from a background spawn.
    background_mode: runInBackground ? "background" : "foreground",
    parent_session_id: spec.parent_session_id,
    root_session_id: spec.root_session_id ?? spec.parent_session_id,
    depth: spec.depth,
    execution_mode: executionMode,
    model: plan.model,
    notify_on_terminal: runInBackground,
    ...(spec.task_summary !== undefined ? { task_summary: spec.task_summary } : {}),
    ...(spec.description !== undefined ? { description: spec.description } : {}),
    ...(spec.team_run_id !== undefined ? { team_run_id: spec.team_run_id } : {}),
    ...(spec.team_name !== undefined ? { team_name: spec.team_name } : {}),
    ...(spec.team_member_name !== undefined ? { team_member_name: spec.team_member_name } : {}),
    ...(spec.team_role !== undefined ? { team_role: spec.team_role } : {}),
    ...(plan.requested_model !== undefined ? { requested_model: plan.requested_model } : {}),
    ...(plan.fallback_models !== undefined ? { fallback_models: plan.fallback_models } : {}),
    ...(plan.resolved_model !== undefined ? { resolved_model: plan.resolved_model } : {}),
    ...(agentType !== undefined ? { agent_type: agentType } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(plan.toolAllowlist !== undefined ? { tool_allow: plan.toolAllowlist } : {}),
    ...(plan.toolDenylist !== undefined ? { tool_deny: plan.toolDenylist } : {}),
  }
}

function ownValue<T>(record: Readonly<Record<string, T>> | undefined, key: string | undefined): T | undefined {
  return record !== undefined && key !== undefined && Object.hasOwn(record, key) ? record[key] : undefined
}

/**
 * The allow list a child is launched with, on start and on every respawn. The record keeps the agent's own list; a
 * team member reports and coordinates through the tools its member extension registers (its bootstrap prompt says
 * so), so for a member those are added here, which also covers a member recorded before this rule. A deny list
 * still removes them.
 */
export function launchToolAllowlist(
  record: Pick<TaskRecord, "tool_allow" | "team_role">,
): readonly string[] | undefined {
  const allow = record.tool_allow
  if (allow === undefined || record.team_role !== "member") return allow
  return [...new Set([...allow, ...MEMBER_EXTENSION_TOOL_NAMES])]
}

// Background mode after promoteToBackground runs. A task already running in the background keeps
// that mode - nothing was promoted. Legacy records carry no spawn mode, so the durable background
// intent (notify_on_terminal) is the only evidence of how they started.
export function promotedBackgroundMode(record: TaskRecord): BackgroundMode {
  if (record.background_mode !== undefined) {
    return record.background_mode === "foreground" ? "promoted" : record.background_mode
  }
  return record.notify_on_terminal ? "background" : "promoted"
}

export function buildManagedSpec(input: {
  readonly record: TaskRecord
  readonly spec: ManagerStartSpec
  readonly plan: ResolvedChildPlan
  readonly cwd: string
  readonly stateDir: string
  readonly traceparent?: string
}): ManagedStartSpec {
  const { record, spec, plan, cwd, stateDir } = input
  const prompt = plan.promptAppend ? `${spec.prompt}\n\n${plan.promptAppend}` : spec.prompt
  const instructions = spec.instructions ?? plan.instructions
  const memberEnv =
    spec.memberEnv === undefined ? undefined : { ...spec.memberEnv, SENPI_TASK_MEMBER_TASK_ID: record.task_id }
  return {
    taskId: record.task_id,
    cwd: spec.cwd ?? cwd,
    stateDir: join(stateDir, "children", record.task_id),
    prompt,
    depth: spec.depth,
    parentSessionId: spec.parent_session_id,
    rootSessionId: spec.root_session_id ?? spec.parent_session_id,
    ...(plan.model !== undefined ? { model: plan.model } : {}),
    ...(plan.requested_model !== undefined ? { requestedModel: plan.requested_model } : {}),
    ...(plan.fallback_models !== undefined ? { fallbackModels: plan.fallback_models } : {}),
    ...(plan.resolved_model !== undefined ? { resolvedModel: plan.resolved_model } : {}),
    ...(plan.variant !== undefined ? { variant: plan.variant } : {}),
    ...(record.agent_type !== undefined ? { agentType: record.agent_type } : {}),
    ...(instructions !== undefined ? { instructions } : {}),
    ...(record.tool_allow !== undefined ? { toolAllowlist: launchToolAllowlist(record) } : {}),
    ...(record.tool_deny !== undefined ? { toolDenylist: record.tool_deny } : {}),
    includeTaskTools: record.owner?.kind !== "dag",
    ...(spec.memberScopedTools !== undefined ? { memberScopedTools: spec.memberScopedTools } : {}),
    ...(spec.memberScopedTools !== undefined
      ? { memberScopedToolNames: spec.memberScopedTools.map((tool) => tool.name) }
      : {}),
    ...(spec.kernelTools !== undefined ? { kernelTools: spec.kernelTools } : {}),
    ...(spec.extensions !== undefined ? { extensions: spec.extensions } : {}),
    ...(memberEnv !== undefined ? { memberEnv } : {}),
    ...(input.traceparent !== undefined ? { traceparent: input.traceparent } : {}),
  }
}

// The v1 spec persisted at spawn for BOTH execution modes: the effective post-planner prompt (never
// the raw pre-planner one), instructions, member-scoped tool NAMES (never executable definitions),
// and cwd. Extensions/member_env are untrusted launch inputs and stay out (rebuilt at respawn).
export function buildSpawnSpecV1(spec: ManagedStartSpec): SpawnSpecV1 {
  return {
    version: 1,
    cwd: spec.cwd,
    prompt: spec.prompt,
    ...(spec.instructions !== undefined ? { instructions: spec.instructions } : {}),
    ...(spec.memberScopedToolNames !== undefined ? { member_scoped_tool_names: spec.memberScopedToolNames } : {}),
  }
}

export type BuildRespawnManagedSpecResult =
  | { readonly ok: true; readonly spec: ManagedStartSpec }
  | { readonly ok: false; readonly code: "spawn_spec_unavailable"; readonly reason: string }

// Rebuild a ManagedStartSpec from ONLY persisted safe fields (the v1 spawn_spec) plus record facts.
// Runtime-only objects (executable tools, extensions, member env) are never read from the record;
// the respawn path re-resolves them from the live process (todo 12). Legacy/missing specs fail
// closed with a typed spawn_spec_unavailable instead of a silently weakened rebuild.
export function buildRespawnManagedSpec(record: TaskRecord, stateDir: string): BuildRespawnManagedSpecResult {
  const spawnSpec = record.spawn_spec
  if (spawnSpec === undefined || !isSpawnSpecV1(spawnSpec)) {
    return {
      ok: false,
      code: "spawn_spec_unavailable",
      reason: "record has no persisted v1 spawn_spec to rebuild from",
    }
  }
  return {
    ok: true,
    spec: {
      taskId: record.task_id,
      cwd: spawnSpec.cwd,
      stateDir: join(stateDir, "children", record.task_id),
      prompt: spawnSpec.prompt,
      depth: record.depth,
      parentSessionId: record.parent_session_id,
      rootSessionId: record.root_session_id,
      model: record.model,
      ...(record.requested_model !== undefined ? { requestedModel: record.requested_model } : {}),
      ...(record.fallback_models !== undefined ? { fallbackModels: record.fallback_models } : {}),
      ...(record.resolved_model !== undefined ? { resolvedModel: record.resolved_model } : {}),
      // The persisted variant mirror carries the child's thinking level; recover it exactly like the
      // existing rpc respawn path does, or a rebuilt child silently loses its reasoning effort.
      ...(record.resolved_model?.variant === undefined ? {} : { variant: record.resolved_model.variant }),
      ...(record.agent_type !== undefined ? { agentType: record.agent_type } : {}),
      ...(spawnSpec.instructions !== undefined ? { instructions: spawnSpec.instructions } : {}),
      ...(record.tool_allow !== undefined ? { toolAllowlist: launchToolAllowlist(record) } : {}),
      ...(record.tool_deny !== undefined ? { toolDenylist: record.tool_deny } : {}),
      includeTaskTools: record.owner?.kind !== "dag",
      ...(spawnSpec.member_scoped_tool_names !== undefined
        ? { memberScopedToolNames: spawnSpec.member_scoped_tool_names }
        : {}),
    },
  }
}

export const CONTINUE_SUGGESTION = "Use task_output to read the final result."

export function inSession(record: TaskRecord, sessionId: string): boolean {
  return record.parent_session_id === sessionId || record.root_session_id === sessionId
}

// Fold a spawned child's OS pid onto its record, or return undefined when nothing should change: an
// in-process child (no pid) and an already-terminal record are both left untouched so a settled task
// is never resurrected and an in-process record stays byte-identical.
export function recordSpawnedPid(record: TaskRecord, pid: number | undefined): TaskRecord | undefined {
  if (pid === undefined || isTerminalRecord(record)) return undefined
  return { ...record, pid }
}

// Fold a DAEMON SESSION child's identity onto its record: the socket, routing id and session path a
// later process reattaches (or parks) that session through. Every other child leaves the field
// absent - a per-child process is already identified by its pid, and an in-process child by
// nothing - and an already-terminal record is left untouched so a settled task is never resurrected.
export function recordSpawnedRunner(
  record: TaskRecord,
  kind: ManagedChildHandle["kind"],
  hostSession: ManagedChildHandle["hostSession"],
): TaskRecord | undefined {
  if (isTerminalRecord(record) || kind !== "host-session" || hostSession === undefined) return undefined
  return {
    ...record,
    runner_kind: "host-session",
    host_session: {
      ...record.host_session,
      ...hostSessionFacts(hostSession),
      ...(record.effect_seq === undefined ? {} : { effect_seq: record.effect_seq }),
    },
  }
}

function hostSessionFacts(
  hostSession: NonNullable<ManagedChildHandle["hostSession"]>,
): NonNullable<TaskRecord["host_session"]> {
  return {
    socket: hostSession.socket,
    routing_id: hostSession.routingId,
    session_path: hostSession.sessionPath,
    instance_id: hostSession.instanceId,
  }
}

/**
 * What reaches a child from outside this process: its OS pid, or its daemon session. An in-process
 * child has neither - it ends with this process - so its identity is empty.
 */
export type ChildIdentity = Pick<TaskRecord, "pid" | "runner_kind" | "host_session">

export function childIdentityOf(source: TaskRecord | ManagedChildHandle): ChildIdentity {
  if ("notification" in source) {
    return {
      ...(source.pid === undefined ? {} : { pid: source.pid }),
      ...(source.runner_kind === undefined ? {} : { runner_kind: source.runner_kind }),
      ...(source.host_session === undefined ? {} : { host_session: source.host_session }),
    }
  }
  return {
    ...(source.pid === undefined ? {} : { pid: source.pid }),
    ...(source.kind !== "host-session" || source.hostSession === undefined
      ? {}
      : { runner_kind: "host-session" as const, host_session: hostSessionFacts(source.hostSession) }),
  }
}

export function hasChildIdentity(identity: ChildIdentity): boolean {
  return identity.pid !== undefined || identity.host_session !== undefined
}

// Fold the spawned child's own session id onto its record. External readers join a grandchild
// session's parent_session_id back to this field. Empty/missing ids and already-terminal records
// leave the record untouched so a settled task is never resurrected.
export function recordSpawnedChildSession(record: TaskRecord, sessionId: string | undefined): TaskRecord | undefined {
  if (sessionId === undefined || sessionId.length === 0 || isTerminalRecord(record)) return undefined
  return { ...record, child_session_id: sessionId }
}

export function isTerminalRecord(record: TaskRecord): boolean {
  return (
    record.status === "completed" ||
    record.status === "error" ||
    record.status === "cancelled" ||
    record.status === "interrupted" ||
    record.status === "lost"
  )
}
